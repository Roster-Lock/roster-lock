import { describe, expect, it } from "vitest";
import { describeFetchError } from "../src/release";

function netError(message: string, code: string){
  return Object.assign(new Error(message), { code });
}

describe("describeFetchError", () => {
  it("surfaces the network cause behind Node's bare 'fetch failed'", () => {
    const e = new TypeError("fetch failed", {
      cause: netError("connect ENETUNREACH 172.182.252.137:443 - Local (0.0.0.0:0)", "ENETUNREACH"),
    });
    expect(describeFetchError(e)).toBe(
      "fetch failed (connect ENETUNREACH 172.182.252.137:443 - Local (0.0.0.0:0))"
    );
  });

  it("lists each attempt when the cause is an AggregateError", () => {
    const e = new TypeError("fetch failed", {
      cause: new AggregateError([
        netError("connect ECONNREFUSED 1.2.3.4:443", "ECONNREFUSED"),
        netError("", "ENETUNREACH"),
      ]),
    });
    expect(describeFetchError(e)).toBe("fetch failed (connect ECONNREFUSED 1.2.3.4:443; ENETUNREACH)");
  });

  it("prefixes the code when the message doesn't already include it", () => {
    const e = new TypeError("fetch failed", { cause: netError("getaddrinfo failed", "ENOTFOUND") });
    expect(describeFetchError(e)).toBe("fetch failed (ENOTFOUND: getaddrinfo failed)");
  });

  it("reports the HTTP status for a non-ok response", () => {
    expect(describeFetchError(Object.assign(new Error("Fetch Failed"), { statusCode: 502 }))).toBe("HTTP 502");
  });

  it("falls back to the message when there's no cause", () => {
    expect(describeFetchError(new Error("The operation was aborted due to timeout"))).toBe(
      "The operation was aborted due to timeout"
    );
  });
});
