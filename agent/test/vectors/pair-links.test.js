import { describe, it } from "node:test";
import { loadVectors } from "../../src/protocol-files.js";
import { pairLinkCases } from "../../src/selftest.js";

describe("pair-links.json", () => {
  for (const { name, fn } of pairLinkCases(loadVectors("pair-links"))) it(name, fn);
});
