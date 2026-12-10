import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SOFIA_POLICY, SofiaConversationEngine } from "./sofia-conversation";

test("Sofia recognizes a configured Other category by its saved name", () => {
  const policy = {
    ...DEFAULT_SOFIA_POLICY,
    downPaymentRanges: {
      ...DEFAULT_SOFIA_POLICY.downPaymentRanges,
      "carro de lujo": { min: 6_000, max: 8_500 },
    },
  };
  const result = new SofiaConversationEngine(policy).processTurn({
    dealerName: "Dealer local",
    latestMessage: "Busco un carro de lujo",
    priorFacts: {},
    turnCount: 1,
    isFirstTurn: true,
  });
  assert.equal(result.facts.vehicle_category, "carro de lujo");
});
