import type {
    Page,
    Request as PlaywrightRequest,
    Response as PlaywrightResponse,
    Route
} from "@playwright/test";
import { expect, Interceptor, test } from "playwright-interceptor";
import { HOST } from "playwright-interceptor-server/src/resources/constants";

/**
 * A "pure" test: it never navigates a page. Instead it builds a fake Playwright `Page` that records
 * the handlers the Interceptor registers on `start()`, then drives those handlers directly with
 * hand-crafted fake `Route` / `Request` / `Response` objects.
 *
 * This is deliberately artificial: the goal is to force the defensive error/edge branches that a
 * real browser almost never triggers, and which therefore stayed uncovered:
 * - a non-fetch/xhr request whose `route.continue()` throws (the "ignored resource" catch),
 * - an unparsable url-encoded body (the `normalizeRequestBody` catch),
 * - an invalid `page.url()` (the `isCrossDomain` catch),
 * - `route.continue()` throwing a non-closed error (the `onRequestError` path),
 * - `response.text()` throwing (the body-read catch),
 * - `page.unroute()` rejecting on teardown (the `destroy` catch).
 */
type RouteHandler = (route: Route, request: PlaywrightRequest) => Promise<void>;

test.describe("Interceptor - pure error paths", () => {
    test("covers the defensive branches with fake route objects", async () => {
        const listeners: Record<string, (arg: unknown) => unknown> = {};
        let routeHandler: RouteHandler | undefined;
        let pageUrl = `http://${HOST}/`;
        let unrouteShouldThrow = false;

        // a fake Page that just records what the interceptor subscribes to
        const fakePage = {
            url: () => pageUrl,
            on: (event: string, handler: (arg: unknown) => unknown) => {
                listeners[event] = handler;
            },
            off: () => undefined,
            route: async (_pattern: string, handler: RouteHandler) => {
                routeHandler = handler;
            },
            unroute: async () => {
                if (unrouteShouldThrow) {
                    throw new Error("unroute failed");
                }
            }
        } as unknown as Page;

        const interceptor = new Interceptor(fakePage, { titlePath: ["pure"] });

        await interceptor.start();

        expect(routeHandler).toBeDefined();

        const handleRoute = routeHandler!;
        const handleResponse = listeners["response"]!;
        const handleRequestFailed = listeners["requestfailed"]!;

        const makeRequest = (over: Record<string, () => unknown>) =>
            ({
                resourceType: () => "fetch",
                url: () => `http://${HOST}/api/pure`,
                method: () => "GET",
                headers: () => ({}),
                postData: () => null,
                ...over
            }) as unknown as PlaywrightRequest;

        // 1) a non-fetch/xhr resource whose continue() throws -> the "ignored resource" catch
        await handleRoute(
            {
                continue: async () => {
                    throw new Error("closing");
                }
            } as unknown as Route,
            makeRequest({ resourceType: () => "image" })
        );

        // 2) a fetch with an unparsable url-encoded body (normalizeRequestBody catch) + an invalid
        //    page url (isCrossDomain catch) + continue() throwing a non-closed error, which routes
        //    through the onRequestError path.
        pageUrl = "not a valid url";

        let capturedError: unknown;

        interceptor.onRequestError((_init, error) => {
            capturedError = error;
        });

        await handleRoute(
            {
                continue: async () => {
                    throw new Error("boom");
                },
                // abort also throwing exercises the inner abort catch
                abort: async () => {
                    throw new Error("abort failed");
                }
            } as unknown as Route,
            makeRequest({
                method: () => "POST",
                headers: () => ({ "content-type": "application/x-www-form-urlencoded" }),
                // an array is an invalid URLSearchParams init and makes the parser throw
                postData: () => [1, 2, 3]
            })
        );

        expect(capturedError).toBeInstanceOf(Error);

        pageUrl = `http://${HOST}/`;

        // 3) a passthrough fetch (adds an item) followed by a response whose text() throws ->
        //    the body-read catch in handleResponse. Throwing synchronously means the fallback
        //    `sleep(BODY_READ_TIMEOUT)` is never created (no dangling timer).
        const passthroughRequest = makeRequest({ url: () => `http://${HOST}/api/pure-2` });

        await handleRoute(
            { continue: async () => undefined } as unknown as Route,
            passthroughRequest
        );

        await handleResponse({
            request: () => passthroughRequest,
            text: () => {
                throw new Error("cannot read body");
            },
            headers: () => ({}),
            status: () => 200,
            statusText: () => "OK"
        } as unknown as PlaywrightResponse);

        const item = interceptor
            .getStats()
            .find((entry) => entry.url.toString().includes("pure-2"));

        expect(item).not.toBeUndefined();
        expect(item!.response?.body).toEqual("");

        // 4) a `requestfailed` for a request that was never routed -> the early-return guard in
        //    handleRequestFailed (the request is not in the internal map).
        handleRequestFailed(makeRequest({ url: () => `http://${HOST}/api/never-seen` }));

        // 5) destroy while unroute() rejects -> the unroute catch
        unrouteShouldThrow = true;

        await interceptor.destroy();
    });
});

test.describe("Interceptor - pure onDemand routing", () => {
    const makeRequest = (url: string, resourceType = "fetch", startTime = 0) =>
        ({
            resourceType: () => resourceType,
            url: () => url,
            method: () => "GET",
            headers: () => ({}),
            postData: () => null,
            // the start of the request in the browser, 0 when Playwright did not report it
            timing: () => ({ startTime })
        }) as unknown as PlaywrightRequest;

    const makeResponse = (request: PlaywrightRequest, body: string) =>
        ({
            request: () => request,
            headers: () => ({}),
            status: () => 200,
            statusText: () => "OK",
            body: async () => Buffer.from(body),
            text: async () => body
        }) as unknown as PlaywrightResponse;

    /**
     * A fake Page that records the event listeners and the route / unroute calls
     */
    const createFakePage = () => {
        const calls: string[] = [];
        const listeners: Record<string, (arg: unknown) => unknown> = {};
        const state = {
            routeHandler: undefined as RouteHandler | undefined,
            routeShouldReject: false,
            unrouteShouldThrow: false
        };

        const page = {
            url: () => `http://${HOST}/`,
            on: (event: string, handler: (arg: unknown) => unknown) => {
                listeners[event] = handler;
            },
            off: (event: string) => {
                delete listeners[event];
            },
            route: async (_pattern: string, handler: RouteHandler) => {
                calls.push("route");

                if (state.routeShouldReject) {
                    throw new Error("Target page, context or browser has been closed");
                }

                state.routeHandler = handler;
            },
            unroute: async () => {
                calls.push("unroute");

                if (state.unrouteShouldThrow) {
                    throw new Error("unroute failed");
                }
            }
        } as unknown as Page;

        return { calls, listeners, page, state };
    };

    test("a mock registered before start: start registers the route, destroy removes it", async () => {
        const { calls, listeners, page, state } = createFakePage();
        const interceptor = new Interceptor(page, { routing: "onDemand" });

        interceptor.mockResponse("**/api/early", { body: {} });

        // not started yet, nothing is registered
        expect(calls).toEqual([]);

        await interceptor.start();

        expect(calls).toEqual(["route"]);
        expect(Object.keys(listeners).sort()).toEqual(["request", "requestfailed", "response"]);

        // the unroute rejection on teardown is caught
        state.unrouteShouldThrow = true;
        await interceptor.destroy();

        expect(calls).toEqual(["route", "unroute"]);
        expect(Object.keys(listeners)).toEqual([]);
    });

    test("tracks without a route, stores the bodies up to the limit, routes only for mocks", async () => {
        const { calls, listeners, page, state } = createFakePage();
        const interceptor = new Interceptor(page, { responseBody: 10, routing: "onDemand" });

        await interceptor.start();

        // tracking only: no route
        expect(calls).toEqual([]);

        const handleRequest = listeners["request"]!;
        const handleResponse = listeners["response"]!;

        // not fetch / xhr: not logged
        handleRequest(makeRequest(`http://${HOST}/image.png`, "image"));

        expect(interceptor.requestCalls()).toBe(0);

        // without a declared size, the body bigger than the limit is replaced by a note
        const big = makeRequest(`http://${HOST}/api/big`);
        const small = makeRequest(`http://${HOST}/api/small`);

        handleRequest(big);
        handleRequest(small);
        await handleResponse(makeResponse(big, "x".repeat(20)));
        await handleResponse(makeResponse(small, "small"));

        // a declared size over the limit: the body is not read at all
        const declared = makeRequest(`http://${HOST}/api/declared`);

        handleRequest(declared);
        await handleResponse({
            ...makeResponse(declared, ""),
            body: () => {
                throw new Error("the body must not be read");
            },
            finished: async () => null,
            headers: () => ({ "content-length": "50" })
        } as unknown as PlaywrightResponse);

        expect(interceptor.getStats().map((entry) => entry.response?.body)).toEqual([
            "[response body of 20 bytes not stored]",
            "small",
            "[response body of 50 bytes not stored]"
        ]);

        // the browser started the request 5 s ago: the duration counts from there
        const started = makeRequest(`http://${HOST}/api/started`, "fetch", Date.now() - 5000);

        handleRequest(started);
        await handleResponse(makeResponse(started, ""));

        const startedDuration = interceptor.getLastRequest("**/api/started")?.duration ?? 0;

        expect(startedDuration).toBeGreaterThanOrEqual(5000);
        expect(startedDuration).toBeLessThan(6000);

        // the first mock registers the route, the next registrations reuse it
        interceptor.mockResponse("**/api/mocked", { body: { mocked: true } });
        interceptor.throttleRequest("**/api/throttled", 10);

        await interceptor.routeReady();

        expect(calls).toEqual(["route"]);

        let fallbacks = 0;
        const routeHandler = state.routeHandler!;

        // a routed request which is not logged (a style sheet) goes on to the next route handler,
        // a throwing fallback (a closing page) is caught
        await routeHandler(
            {
                fallback: async () => {
                    fallbacks++;

                    throw new Error("closing");
                }
            } as unknown as Route,
            makeRequest(`http://${HOST}/style.css`, "stylesheet")
        );

        // a logged request without a mock, throttle or delay goes on to the next route handler
        const plain = makeRequest(`http://${HOST}/api/plain`);

        handleRequest(plain);
        await routeHandler({ fallback: async () => void fallbacks++ } as unknown as Route, plain);

        expect(fallbacks).toBe(2);

        // recreate removes the route
        await interceptor.recreate();

        expect(calls).toEqual(["route", "unroute"]);

        await interceptor.destroy();
    });

    test("a route which cannot be registered rejects routeReady and is not unhandled", async () => {
        const { calls, page, state } = createFakePage();
        const interceptor = new Interceptor(page, { routing: "onDemand" });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);

        process.on("unhandledRejection", onUnhandled);

        try {
            await interceptor.start();

            state.routeShouldReject = true;
            // nobody awaits the registration here, as with a mock registered on a closing page
            interceptor.delayRequest("**/api/delayed", 10);

            // let a possible unhandled rejection be reported
            await new Promise((resolve) => setTimeout(resolve, 50));

            expect(unhandled).toEqual([]);

            await expect(interceptor.routeReady()).rejects.toThrow("closed");

            // the failed registration is not removed again
            await interceptor.destroy();

            expect(calls).toEqual(["route"]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });
});
