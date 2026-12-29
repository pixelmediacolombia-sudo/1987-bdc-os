import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SofiaConversationEngine,
  classifyLead,
} from "@/modules/decisions/domain/sofia-conversation";
import { LocalPolicyPackProvider } from "@/modules/memory/infrastructure/policies/local-policy-pack.provider";

async function sharedDealerEngine(): Promise<SofiaConversationEngine> {
  const policy = await new LocalPolicyPackProvider().load("shared_dealer_v1");
  assert.ok(policy.sofia);
  return new SofiaConversationEngine({
    ...policy.sofia,
    downPaymentRanges: {
      sedan: { min: 1500, max: 2000 },
      suv: { min: 2000, max: 3000 },
      "work truck": { min: 2500 },
    },
  });
}

test("shared policy contains common qualification guidance and no dealer identity or address", async () => {
  const policy = await new LocalPolicyPackProvider().load("shared_dealer_v1");
  assert.equal(policy.version, "shared_dealer_v1");
  assert.equal(policy.sofia?.knowledge?.id, "shared_dealer");
  assert.equal(policy.sofia?.knowledge?.dealer, undefined);
  assert.doesNotMatch(JSON.stringify(policy), /Dealer Demo|8606 Wise Ave|Baltimore/i);
  assert.deepEqual(policy.sofia?.downPaymentRanges, {});
  assert.equal(policy.sofia?.knowledge?.modelCategories.tacoma, "work truck");
  assert.doesNotMatch(policy.sofia?.knowledge?.requirements.es ?? "", /referencias/i);
});

test("shared engine greets using the runtime dealer name and asks for the name without inventing a floor", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Cars Inc.",
    latestMessage: "Estoy buscando una Tacoma",
    priorFacts: {},
    turnCount: 1,
    isFirstTurn: true,
    contactChannel: "WhatsApp",
    language: "es",
  });

  assert.equal(result.facts.vehicle_category, "work truck");
  assert.match(result.response ?? "", /Dealer Demo Cars Inc\./);
  assert.doesNotMatch(result.response ?? "", /\$2,500/);
  assert.match(result.response ?? "", /¿Con quién tengo el gusto\?/);
  assert.doesNotMatch(result.response ?? "", /te llamas|¿cómo/);
});

test("unconfigured shared policy captures a down payment without inventing a target", async () => {
  const policy = await new LocalPolicyPackProvider().load("shared_dealer_v1");
  assert.ok(policy.sofia);
  const engine = new SofiaConversationEngine(policy.sofia);
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Tengo 1000 de enganche",
    priorFacts: { vehicle_category: "suv", vehicle_use: "solo" },
    turnCount: 2,
    contactChannel: "WhatsApp",
  });
  assert.equal(result.facts.down_payment_declared, 1000);
  assert.equal(result.facts.down_payment_push_target, undefined);
  assert.doesNotMatch(result.response ?? "", /1,500|2,000|2,500/);
});

test("Dealer Demo normalizes 1k, does not reopen the down-payment box, and starts the staircase", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "1k",
    priorFacts: {
      contact_name: "Juan",
      vehicle_category: "work truck",
      down_payment_declared: undefined,
    },
    turnCount: 2,
    contactChannel: "WhatsApp",
    language: "es",
  });

  assert.equal(result.facts.down_payment_declared, 1000);
  assert.doesNotMatch(result.response ?? "", /¿Con cuánto contaría para el enganche\?/i);
  assert.match(result.response ?? "", /llegar a esa cantidad/);
  assert.equal(result.facts.negotiation_step, "reach_floor");
});

test("Dealer Demo advances the below-floor negotiation staircase one card at a time", async () => {
  const engine = await sharedDealerEngine();
  const baseFacts = { contact_name: "Juan", vehicle_category: "suv" };
  const stepOne = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Tengo $1,000 de enganche",
    priorFacts: baseFacts,
    turnCount: 2,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(stepOne.facts.negotiation_step, "reach_floor");
  assert.match(stepOne.response ?? "", /depende del financiamiento/i);
  assert.match(stepOne.response ?? "", /¿cree que pueda llegar a esa cantidad\?/i);
  assert.doesNotMatch(stepOne.response ?? "", /es necesario|tiene que llegar/i);
  assert.equal((stepOne.response?.match(/\?/g) ?? []).length, 1);

  const stepTwo = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "No",
    priorFacts: stepOne.facts,
    turnCount: 3,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(stepTwo.facts.negotiation_step, "trade_in");
  assert.match(
    stepTwo.response ?? "",
    /¿Y no tiene un carro que pueda entregar\? Eso le ayudaría con el enganche\./i,
  );
  assert.doesNotMatch(stepTwo.response ?? "", /alrededor de|\$2,000/i);
  assert.equal((stepTwo.response?.match(/\?/g) ?? []).length, 1);

  const stepThree = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "No tengo carro",
    priorFacts: stepTwo.facts,
    turnCount: 4,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(stepThree.facts.negotiation_step, "other_options");
  assert.match(stepThree.response ?? "", /¿Estaría abierto a otras opciones\?/i);
  assert.doesNotMatch(stepThree.response ?? "", /alrededor de|\$2,000/i);

  const closed = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "No",
    priorFacts: stepThree.facts,
    turnCount: 5,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(closed.facts.negotiation_step, "closed");
  assert.equal(closed.leadLevel, "C");
  assert.equal(closed.nextStep, "follow_up");
  assert.match(closed.response ?? "", /Cualquier cosa me escribe y le busco algo que le sirva\./i);
});

test("Dealer deterministic repetition guard changes a repeated staircase floor output", async () => {
  const engine = await sharedDealerEngine();
  const previous =
    "Para SUVs normalmente andamos alrededor de $2,000 de enganche. El enganche final depende del financiamiento, pero no se preocupe, nosotros le ayudamos - ¿cree que pueda llegar a esa cantidad?";
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "todavía no",
    priorFacts: {
      contact_name: "Juan",
      vehicle_category: "suv",
      down_payment_declared: 1000,
      negotiation_step: "none",
    },
    turnCount: 3,
    contactChannel: "WhatsApp",
    language: "es",
    lastResponse: previous,
  });

  assert.match(result.response ?? "", /me confirma si podría llegar a esa cantidad/i);
  assert.doesNotMatch(result.response ?? "", /andamos alrededor de \$2,000/i);
});

test("Dealer Demo does not restart the staircase after the customer accepts the reference amount", async () => {
  const engine = await sharedDealerEngine();
  const first = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Tengo 1000",
    priorFacts: { contact_name: "Juan", vehicle_category: "suv" },
    turnCount: 2,
    contactChannel: "WhatsApp",
    language: "en",
  });
  const accepted = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Yes",
    priorFacts: first.facts,
    turnCount: 3,
    contactChannel: "WhatsApp",
    language: "en",
  });
  assert.equal(accepted.facts.push_accepted, true);
  assert.equal(accepted.facts.negotiation_step, "none");
  assert.match(accepted.response ?? "", /vehicle to trade in/i);
  assert.doesNotMatch(accepted.response ?? "", /Would it be possible to reach/i);
});

test("Dealer Demo does not treat an income-proof answer as acceptance of the down-payment push", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "si tengo estados de cuenta",
    priorFacts: {
      contact_name: "Ana",
      vehicle_model_interest: "Rav4",
      vehicle_category: "suv",
      down_payment_declared: 1000,
      down_payment_push_target: 2000,
      negotiation_step: "reach_floor",
      has_trade_in: false,
      first_time_buyer: true,
      purchase_timeline: "this_month",
    },
    turnCount: 6,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(result.facts.push_accepted, undefined);
  assert.equal(result.facts.down_payment_accepted, undefined);
  assert.notEqual(result.leadLevel, "A");
});

test("Dealer Demo answers requirements before asking the next missing box", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "¿Qué requisitos necesito para comprar?",
    priorFacts: { contact_name: "Juan", vehicle_category: "sedan" },
    turnCount: 2,
    contactChannel: "WhatsApp",
    language: "es",
  });

  assert.match(result.response ?? "", /identificación|comprobante de ingresos/i);
  assert.match(result.response ?? "", /¿Con cuánto contaría para el enganche\?/i);
  assert.equal((result.response?.match(/\?/g) ?? []).length, 1);
});

test("Dealer Demo asks for a phone only on Messenger and skips it on WhatsApp", async () => {
  const engine = await sharedDealerEngine();
  const facts = {
    contact_name: "Juan",
    vehicle_category: "sedan",
    down_payment_declared: 1500,
    has_trade_in: false,
    first_time_buyer: true,
    purchase_timeline: "this_week" as const,
    has_income_proof: true,
  };
  const messenger = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Gracias",
    priorFacts: facts,
    turnCount: 8,
    contactChannel: "Messenger",
    language: "es",
  });
  const whatsapp = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Gracias",
    priorFacts: facts,
    turnCount: 8,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.match(messenger.response ?? "", /número de teléfono/i);
  assert.doesNotMatch(whatsapp.response ?? "", /número de teléfono/i);
});

test("Dealer Demo supports the English response layer without changing the rules", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "What do I need to buy a vehicle?",
    priorFacts: { contact_name: "Juan", vehicle_category: "suv" },
    turnCount: 2,
    contactChannel: "Messenger",
    language: "en",
  });
  assert.match(result.response ?? "", /advisor can confirm|policies of the dealer/i);
  assert.match(result.response ?? "", /income documents/i);
  assert.equal((result.response?.match(/\?/g) ?? []).length, 1);
});

test("Dealer Demo classification follows A/B/C and does not ask employment length", async () => {
  const policy = await new LocalPolicyPackProvider().load("shared_dealer_v1");
  assert.ok(policy.sofia);
  const dealerPolicy = { ...policy.sofia, downPaymentRanges: { suv: { min: 2000 } } };
  const a = classifyLead(
    {
      contact_name: "Juan",
      contact_channel: "whatsapp",
      vehicle_category: "suv",
      down_payment_declared: 2000,
      has_income_proof: true,
      purchase_timeline: "this_month",
    },
    dealerPolicy,
  );
  const b = classifyLead(
    {
      contact_name: "Juan",
      contact_channel: "whatsapp",
      vehicle_category: "suv",
      down_payment_declared: 1000,
      has_trade_in: true,
    },
    dealerPolicy,
  );
  const c = classifyLead(
    {
      contact_name: "Juan",
      contact_channel: "whatsapp",
      vehicle_category: "suv",
      down_payment_declared: 1000,
      purchase_timeline: "none",
    },
    dealerPolicy,
  );
  assert.equal(a, "A");
  assert.equal(b, "B");
  assert.equal(c, "C");

  const engine = new SofiaConversationEngine(dealerPolicy);
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Esta semana",
    priorFacts: {
      contact_name: "Juan",
      vehicle_category: "suv",
      down_payment_declared: 2000,
      has_trade_in: false,
      first_time_buyer: true,
    },
    turnCount: 5,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.match(result.response ?? "", /comprobante|talones|estados de cuenta/i);
  assert.doesNotMatch(result.response ?? "", /antigüedad|cuánto tiempo lleva trabajando/i);
});

test("Dealer Demo keeps timeline neutral and does not disqualify a customer who is not ready", async () => {
  const engine = await sharedDealerEngine();
  const filter = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Solo estoy mirando, todavía no tengo fecha.",
    priorFacts: {
      contact_name: "Laura",
      vehicle_category: "suv",
      down_payment_declared: 2000,
      has_trade_in: false,
      first_time_buyer: true,
    },
    turnCount: 6,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.equal(filter.facts.purchase_timeline, "none");
  assert.match(filter.response ?? "", /cuando esté listo/i);

  const close = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "No, por ahora no estoy listo.",
    priorFacts: { ...filter.facts, purchase_timeline: "none" },
    turnCount: 7,
    contactChannel: "WhatsApp",
    language: "es",
  });
  assert.notEqual(close.leadLevel, "C");
  assert.doesNotMatch(close.response ?? "", /Cualquier cosa aquí estamos/i);
  assert.equal(close.nextStep, "ask");
});

test("Dealer Demo handles a photo without commenting on price, condition or availability", async () => {
  const engine = await sharedDealerEngine();
  const result = engine.processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Le mando la foto de mi carro.",
    priorFacts: {
      contact_name: "Laura",
      vehicle_category: "suv",
      down_payment_declared: 2000,
      has_trade_in: false,
      first_time_buyer: true,
    },
    turnCount: 3,
    contactChannel: "WhatsApp",
    language: "es",
    mediaContext: { imageClassifications: ["vehicle_photo"], imageVehicleCategories: ["suv"] },
  });
  assert.match(result.response ?? "", /asesor para que la revise/i);
  assert.match(result.response ?? "", /¿En cuánto tiempo/i);
  assert.doesNotMatch(result.response ?? "", /precio|estado|año|disponib/i);
  assert.equal(result.facts.has_trade_in, false);
});
