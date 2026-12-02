import type { Page } from "@playwright/test";
import {
    ConsoleLogType,
    expect,
    InterceptorRouting,
    test,
    WatchTheConsole
} from "playwright-interceptor";
import { I_TEST_ID_HEADER } from "playwright-interceptor-server/src/resources/constants";

import { getCounter } from "../src/counter";
import { getTestId } from "../src/utils";

/**
 * The tracking options: `routing` (the requests watched through the network events, the route only
 * for mocks, throttles and delays), `responseBody` and the `serializeArgs` / `types` options of
 * WatchTheConsole, set through the fixture options (`test.use`).
 *
 * The whole shared suite also runs with `routing: "onDemand"` (the `chromium-on-demand` project of
 * `playwright.config.ts`); the tests below pin the mode they check with `test.use`.
 */

const cachePath = "/api/routing-cache";

/**
 * Fetch a response with `Cache-Control: public, max-age=3600` twice. The test id header makes the
 * test server count the requests which reach it.
 */
const fetchCacheableTwice = (page: Page, iTestId: string) =>
    page.evaluate(
        async ({ headerName, iTestId, url }) => {
            for (let i = 0; i < 2; i++) {
                const response = await fetch(url, { headers: { [headerName]: iTestId } });

                await response.text();
            }
        },
        { headerName: I_TEST_ID_HEADER, iTestId, url: `${cachePath}?enableCache=true` }
    );

/**
 * Fetch the URLs one after another, the page reads every body (Chromium reports a fetch as
 * finished only after its body was read)
 */
const fetchAll = (page: Page, urls: string[]) =>
    page.evaluate(async (urls) => {
        const statuses: number[] = [];

        for (const url of urls) {
            const response = await fetch(url);

            await response.text();
            statuses.push(response.status);
        }

        return statuses;
    }, urls);

const waitForRecords = async (watchTheConsole: WatchTheConsole, length: number) => {
    await expect
        .poll(() => watchTheConsole.records.length, { timeout: 10000 })
        .toBeGreaterThanOrEqual(length);
    await watchTheConsole.flush();
};

test.describe("Routing - always (default)", () => {
    test.use({ interceptorOptions: { routing: "always" } });

    test("the route turns the HTTP cache off, a cacheable response is requested again", async ({
        interceptor,
        page,
        request
    }) => {
        const iTestId = getTestId(test.info());

        await page.goto("/");
        await fetchCacheableTwice(page, iTestId);
        await interceptor.waitUntilRequestIsDone(`**${cachePath}`);

        expect(await getCounter(request, iTestId)).toHaveLength(2);
        expect(interceptor.requestCalls(`**${cachePath}`)).toBe(2);
    });

    test("routeReady resolves at once, the route is registered by start", async ({
        interceptor
    }) => {
        await expect(interceptor.routeReady()).resolves.toBeUndefined();
    });
});

test.describe("Routing - onDemand", () => {
    test.use({ interceptorOptions: { routing: "onDemand" } });

    test("the HTTP cache stays on, a cacheable response is requested once and logged twice", async ({
        interceptor,
        page,
        request
    }) => {
        const iTestId = getTestId(test.info());

        await page.goto("/");
        await fetchCacheableTwice(page, iTestId);
        await interceptor.waitUntilRequestIsDone(`**${cachePath}`);

        expect(await getCounter(request, iTestId)).toHaveLength(1);

        const stats = interceptor.getStats(`**${cachePath}`);

        expect(stats.map((entry) => [entry.isPending, entry.response?.statusCode])).toEqual([
            [false, 200],
            [false, 200]
        ]);
    });

    test("a request answered by a route registered after the interceptor is logged", async ({
        interceptor,
        page
    }) => {
        const path = "/api/routing-other-route";

        await page.goto("/");
        await page.route(`**${path}`, (route) =>
            route.fulfill({
                body: JSON.stringify({ fromRoute: true }),
                contentType: "application/json",
                status: 500
            })
        );

        expect(await fetchAll(page, [path])).toEqual([500]);

        await interceptor.waitUntilRequestIsDone(`**${path}`);

        const call = interceptor.getLastRequest(`**${path}`);

        expect(call?.response?.statusCode).toBe(500);
        expect(call?.response?.body).toBe(JSON.stringify({ fromRoute: true }));
        // the response was not mocked by the interceptor
        expect(call?.response?.isMock).toBe(false);
    });

    test("a mock registered in the test adds the route, it is applied once and logged as a mock", async ({
        interceptor,
        page
    }) => {
        const path = "/api/routing-mock";

        await page.goto("/");

        interceptor.mockResponse(`**${path}`, { body: { mocked: true }, statusCode: 202 });

        await interceptor.routeReady();

        expect(await fetchAll(page, [path, path])).toEqual([202, 200]);

        await interceptor.waitUntilRequestIsDone(`**${path}`);

        expect(
            interceptor
                .getStats(`**${path}`)
                .map((entry) => [entry.response?.statusCode, entry.response?.isMock])
        ).toEqual([
            [202, true],
            [200, false]
        ]);
    });

    test("a route registered before the first mock still answers its requests", async ({
        interceptor,
        page
    }) => {
        const path = "/api/routing-earlier-route";

        await page.goto("/");
        await page.route(`**${path}`, (route) => route.fulfill({ body: "earlier", status: 418 }));

        // the route of the interceptor is registered later, so it runs first and falls back
        interceptor.mockResponse("**/api/never-requested", { body: {} });

        await interceptor.routeReady();

        expect(await fetchAll(page, [path])).toEqual([418]);

        await interceptor.waitUntilRequestIsDone(`**${path}`);

        expect(interceptor.getLastRequest(`**${path}`)?.response?.body).toBe("earlier");
    });

    test("the duration starts when the browser sent the request, also when Node was busy", async ({
        interceptor,
        page
    }) => {
        const path = "/api/routing-duration";
        const duration = 1000;
        const busyTime = 600;

        await page.goto("/");
        await page.evaluate((url) => {
            setTimeout(() => void fetch(url).then((response) => response.text()), 100);
        }, `${path}?duration=${duration}`);

        // a busy worker: the request event of the request sent meanwhile is handled late
        const busyEnd = Date.now() + busyTime;

        while (Date.now() < busyEnd) {
            // block the event loop
        }

        await interceptor.waitUntilRequestIsDone(`**${path}`);

        expect(interceptor.getLastRequest(`**${path}`)?.duration).toBeGreaterThanOrEqual(duration);
    });

    test("recreate removes the route of a mock, the HTTP cache is on again", async ({
        interceptor,
        page,
        request
    }) => {
        const iTestId = getTestId(test.info());

        await page.goto("/");

        interceptor.mockResponse("**/api/never-requested", { body: {} });

        await interceptor.routeReady();
        await interceptor.recreate();
        await fetchCacheableTwice(page, iTestId);
        await interceptor.waitUntilRequestIsDone(`**${cachePath}`);

        expect(await getCounter(request, iTestId)).toHaveLength(1);
        expect(interceptor.requestCalls(`**${cachePath}`)).toBe(2);
    });
});

const routingModes: InterceptorRouting[] = ["always", "onDemand"];

routingModes.forEach((routing) => {
    test.describe(`Response body [routing='${routing}']`, () => {
        const shortBody = "a short body";
        const longBody = "x".repeat(500);
        const urlOf = (body: string) => `/api/routing-body?responseString=${body}`;

        test.describe("responseBody: false", () => {
            test.use({ interceptorOptions: { responseBody: false, routing } });

            test("no body is stored, the request is done", async ({ interceptor, page }) => {
                await page.goto("/");

                expect(await fetchAll(page, [urlOf(shortBody)])).toEqual([200]);

                await interceptor.waitUntilRequestIsDone("**/api/routing-body");

                const call = interceptor.getLastRequest("**/api/routing-body");

                expect(call?.isPending).toBe(false);
                expect(call?.response?.statusCode).toBe(200);
                expect(call?.response?.body).toBe("");
            });
        });

        test.describe("responseBody: a size limit", () => {
            test.use({ interceptorOptions: { responseBody: 100, routing } });

            test("a body up to the limit is stored, a bigger one is replaced by a note", async ({
                interceptor,
                page
            }) => {
                await page.goto("/");

                expect(await fetchAll(page, [urlOf(shortBody), urlOf(longBody)])).toEqual([
                    200, 200
                ]);

                await interceptor.waitUntilRequestIsDone("**/api/routing-body");

                expect(
                    interceptor.getStats("**/api/routing-body").map((entry) => entry.response?.body)
                ).toEqual([shortBody, "[response body of 500 bytes not stored]"]);
            });
        });
    });
});

test.describe("Fixture options", () => {
    test.use({ interceptorOptions: { requestTimeout: 1000 } });

    test("interceptorOptions.requestTimeout is the default timeout of the wait", async ({
        interceptor,
        page
    }) => {
        await page.goto("/");
        await page.evaluate(() => {
            void fetch("/api/routing-slow?duration=5000");
        });

        await expect(interceptor.waitUntilRequestIsDone("**/api/routing-slow")).rejects.toThrow(
            "(1000ms)"
        );
    });
});

test.describe("WatchTheConsole - serializeArgs: false", () => {
    test.use({ watchTheConsoleOptions: { serializeArgs: false } });

    test("the message text is the only argument", async ({ page, watchTheConsole }) => {
        await page.goto("/");
        await watchTheConsole.flush();

        const before = watchTheConsole.records.length;

        await page.evaluate(() => {
            console.log("text", { a: 1, b: [1, 2] });
        });

        await waitForRecords(watchTheConsole, before + 1);

        const entry = watchTheConsole.log[watchTheConsole.log.length - 1];

        expect(entry.args).toHaveLength(1);
        expect(typeof entry.args[0]).toBe("string");
        expect(String(entry.args[0]).startsWith("text ")).toBe(true);
    });
});

test.describe("WatchTheConsole - types", () => {
    test.describe("errors only", () => {
        test.use({
            watchTheConsoleOptions: { types: [ConsoleLogType.ConsoleError, ConsoleLogType.Error] }
        });

        test("only the console errors and the uncaught errors are recorded", async ({
            page,
            watchTheConsole
        }) => {
            await page.goto("/");
            await page.evaluate(() => {
                console.log("log");
                console.info("info");
                console.warn("warn");
                console.error("error");
                setTimeout(() => {
                    throw new Error("uncaught");
                });
            });

            await expect
                .poll(() => watchTheConsole.records.map((record) => record.type).sort(), {
                    timeout: 10000
                })
                .toEqual([ConsoleLogType.ConsoleError, ConsoleLogType.Error]);
        });
    });

    test.describe("console.log only", () => {
        test.use({ watchTheConsoleOptions: { types: [ConsoleLogType.ConsoleLog] } });

        test("an uncaught error is not recorded", async ({ page, watchTheConsole }) => {
            await page.goto("/");
            await page.evaluate(() => {
                setTimeout(() => {
                    throw new Error("uncaught");
                });
                setTimeout(() => console.log("after the error"), 50);
            });

            await waitForRecords(watchTheConsole, 1);

            expect(watchTheConsole.records.map((record) => record.args)).toEqual([
                ["after the error"]
            ]);
        });
    });
});

test.describe("WatchTheConsole - time of an entry", () => {
    test("currentTime is the dd/MM/yyyy, hh:mm:ss.ms text of dateTime", async ({
        page,
        watchTheConsole
    }) => {
        await page.goto("/");
        await page.evaluate(() => console.log("time"));
        await waitForRecords(watchTheConsole, 1);

        for (const { currentTime, dateTime } of watchTheConsole.records) {
            const date = new Date(dateTime);

            expect(currentTime).toBe(
                `${date.toLocaleTimeString("en-GB", {
                    day: "numeric",
                    month: "numeric",
                    year: "numeric"
                })}.${date.getMilliseconds()}`
            );
        }
    });
});
