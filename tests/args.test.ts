import { describe, it, expect } from "vitest";
import { flagValue, positional } from "../src/utils/args.js";

describe("command-line arguments", () => {
  it("reads the value of a flag", () => {
    expect(flagValue(["--key", "./k.pem", "cert.json"], "key")).toBe("./k.pem");
    expect(flagValue(["cert.json"], "key")).toBeUndefined();
  });

  it("does not take the next flag for a value", () => {
    expect(flagValue(["--key", "--out", "x"], "key")).toBeUndefined();
    expect(flagValue(["--key"], "key")).toBeUndefined();
  });

  it("does not take a flag's value for the positional argument", () => {
    // `aulite certificate show --key ./k.pem` names no certificate file.
    expect(positional(["--key", "./k.pem"])).toBeUndefined();
    expect(positional(["--key", "./k.pem", "cert.json"])).toBe("cert.json");
    expect(positional(["cert.json", "--key", "./k.pem"])).toBe("cert.json");
    expect(positional([])).toBeUndefined();
  });
});
