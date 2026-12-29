import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SOFIA_POLICY,
  SofiaConversationEngine,
  classifyLead,
} from "@/modules/decisions/domain/sofia-conversation";

test("Sofia classifies using dealer-set thresholds without shared employment or document rules", () => {
  const policy = { ...DEFAULT_SOFIA_POLICY, downPaymentRanges: { suv: { min: 2000 } } };
  assert.equal(
    classifyLead(
      {
        contact_value: "15715550134",
        vehicle_category: "suv",
        down_payment_declared: 2500,
        employment_months: 3,
        has_income_proof: false,
      },
      policy,
    ),
    "A",
  );
});

test("Sofia classifies a declared but insufficient down payment as B", () => {
  assert.equal(
    classifyLead(
      { contact_value: "15715550134", vehicle_category: "suv", down_payment_declared: 1000 },
      { ...DEFAULT_SOFIA_POLICY, downPaymentRanges: { suv: { min: 1500 } } },
    ),
    "B",
  );
});

test("Sofia records short tenure and missing documents without marking a hard failure", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons",
    latestMessage: "Llevo 3 meses y no tengo comprobantes de ingresos.",
    priorFacts: {
      contact_name: "Ana",
      contact_value: "15715550134",
      vehicle_category: "suv",
      down_payment_declared: 2500,
    },
    turnCount: 3,
  });
  assert.equal(result.facts.employment_months, 3);
  assert.equal(result.facts.has_income_proof, false);
  assert.equal(result.hardRuleFailure, false);
});

test("Sofia asks for contact after the third turn and does not invent approval", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons Automotive of Culpeper",
    latestMessage: "Quiero una SUV y tengo 2500",
    priorFacts: {},
    turnCount: 3,
  });
  assert.equal(result.nextStep, "ask");
  assert.match(result.response ?? "", /número de teléfono/i);
  assert.equal(result.leadLevel, "C");
});

test("Sofia treats WhatsApp as an existing contact path and skips the phone request", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons Automotive of Culpeper",
    latestMessage: "Quiero una SUV y tengo 2500",
    priorFacts: {},
    turnCount: 3,
    contactChannel: "WhatsApp",
  });
  assert.equal(result.contactCaptured, true);
  assert.equal(result.facts.contact_channel, "whatsapp");
  assert.doesNotMatch(result.response ?? "", /número de teléfono/i);
  assert.match(result.response ?? "", /¿Es para ti o para la familia\?/i);
});

test("Sofia keeps requesting a phone number on Messenger when it is missing", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons Automotive of Culpeper",
    latestMessage: "Tengo una SUV y cuento con 2500",
    priorFacts: {},
    turnCount: 3,
    contactChannel: "Messenger",
  });
  assert.equal(result.contactCaptured, false);
  assert.match(result.response ?? "", /número de teléfono/i);
});

test("Sofia opens with dealer identity and reacts before asking", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons Automotive of Culpeper",
    latestMessage: "Hola, busco una SUV.",
    priorFacts: {},
    turnCount: 1,
    isFirstTurn: true,
  });
  assert.equal(
    result.response,
    "Hola! Te saludamos desde Koons Automotive of Culpeper. Soy Sofía.\nPerfecto, te ayudo con esa SUV. ¿Es para ti o para la familia?",
  );
});

test("Sofia ignores Facebook promotional metadata when opening a WhatsApp conversation", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage:
      "*Headline:* $200 Seguro + $500 de Bono GRATIS\n*Source URL:* https://fb.me/example\n\n¡Hola! Quiero más información",
    priorFacts: {},
    turnCount: 1,
    isFirstTurn: true,
    contactChannel: "WhatsApp",
  });

  assert.equal(result.facts.down_payment_declared, undefined);
  assert.equal(result.facts.vehicle_model_interest, undefined);
  assert.match(result.response ?? "", /¿Qué carro estás buscando financiar/i);
});

test("Sofia records a specific vehicle model and ignores its model year as a down payment", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Quiero un Toyota Corolla 2015",
    priorFacts: {},
    turnCount: 2,
    contactChannel: "WhatsApp",
  });

  assert.equal(result.facts.vehicle_model_interest, "Toyota Corolla 2015");
  assert.equal(result.facts.down_payment_declared, undefined);
  assert.match(result.response ?? "", /¿Es para ti o para la familia\?/i);
});

test("Sofia selects the explicit down payment instead of a vehicle model year", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Busco un Toyota Corolla 2015 y cuento con $2,000 de enganche",
    priorFacts: {},
    turnCount: 2,
    contactChannel: "WhatsApp",
  });

  assert.equal(result.facts.vehicle_model_interest, "Toyota Corolla 2015");
  assert.equal(result.facts.down_payment_declared, 2000);
});

test("Sofia reacts to each captured answer before asking the next question", () => {
  const engine = new SofiaConversationEngine();
  const family = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Es para mi familia",
    priorFacts: { vehicle_category: "suv" },
    turnCount: 2,
  });
  assert.equal(
    family.response,
    "Perfecto, para familia la SUV es buena opción.\n¿Con cuánto cuentas para el enganche?",
  );
  const downPayment = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Cuento con $2,500",
    priorFacts: family.facts,
    turnCount: 3,
    contactChannel: "WhatsApp",
  });
  assert.match(downPayment.response ?? "", /^Va, con eso ya tenemos con qué trabajar\.\n/);
  assert.match(downPayment.response ?? "", /parte de pago/);
  const noTrade = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "No tengo carro para darlo como parte de pago",
    priorFacts: downPayment.facts,
    turnCount: 4,
    contactChannel: "WhatsApp",
  });
  assert.equal(
    noTrade.response,
    "Entendido, seguimos sin vehículo de cambio.\n¿Ya has financiado un carro antes en Estados Unidos?",
  );
  const firstTime = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Es la primera vez que financio",
    priorFacts: noTrade.facts,
    turnCount: 5,
    contactChannel: "WhatsApp",
  });
  assert.equal(
    firstTime.response,
    "Perfecto, muchos empiezan así. Trabajamos con bancos para primera compra.\n¿Tiene algún comprobante de ingresos que el asesor pueda revisar con usted?",
  );
});

test("Sofia extracts all facts from the single-sentence audio transcript", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Hola, busco una SUV para mi familia y tengo como dos mil de enganche.",
    priorFacts: {},
    turnCount: 1,
    isFirstTurn: true,
    contactChannel: "WhatsApp",
  });

  assert.equal(result.facts.vehicle_category, "suv");
  assert.equal(result.facts.vehicle_use, "familia");
  assert.equal(result.facts.down_payment_declared, 2000);
  assert.match(result.response ?? "", /parte de pago/);
  assert.doesNotMatch(result.response ?? "", /con qu[eé] cuentas para el enganche/i);
});

test("Sofia selects the trade-in wording from the vehicle down-payment range", () => {
  const engine = new SofiaConversationEngine({
    ...DEFAULT_SOFIA_POLICY,
    downPaymentRanges: { suv: { min: 2000, max: 3000 } },
  });
  const nearMinimum = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Cuento con $2,500",
    priorFacts: { vehicle_category: "suv", vehicle_use: "familia" },
    turnCount: 3,
    contactChannel: "WhatsApp",
  });
  assert.match(nearMinimum.response ?? "", /Eso te ayudaría bastante con el enganche/);
  const topOfRange = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Cuento con $3,000",
    priorFacts: { vehicle_category: "suv", vehicle_use: "familia" },
    turnCount: 3,
    contactChannel: "WhatsApp",
  });
  assert.match(topOfRange.response ?? "", /¿Traes algún carro para dar de cambio\?/);
});

test("Sofia acknowledges a vehicle photo, records only the trade-in boolean and asks for details", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons",
    latestMessage: "Adjunto de image",
    priorFacts: { vehicle_category: "suv", vehicle_use: "familia", down_payment_declared: 2500 },
    mediaContext: { imageClassifications: ["vehicle_photo"] },
    turnCount: 4,
    contactChannel: "WhatsApp",
  });
  assert.equal(result.facts.has_trade_in, true);
  assert.equal(result.facts.trade_in_description, undefined);
  assert.equal(
    result.response,
    "Se ve bien. El gerente lo tasa cuando vengas.\n¿De qué año, marca y modelo es?",
  );
});

test("Sofia uses a vehicle category identified by image without asking for the category again", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Dealer Demo Inc.",
    latestMessage: "Adjunto de image",
    priorFacts: {},
    mediaContext: { imageClassifications: ["vehicle_photo"], imageVehicleCategories: ["suv"] },
    turnCount: 1,
    isFirstTurn: true,
  });

  assert.equal(result.facts.vehicle_category, "suv");
  assert.equal(result.facts.has_trade_in, true);
  assert.match(result.response ?? "", /Se ve buena esa SUV\./);
  assert.match(result.response ?? "", /para la familia/);
  assert.doesNotMatch(result.response ?? "", /qu[eé] carro est[aá]s buscando/i);
});

test("Sofia records document classifications as booleans without document contents", () => {
  const result = new SofiaConversationEngine().processTurn({
    dealerName: "Koons",
    latestMessage: "Adjunto de image",
    priorFacts: { vehicle_category: "suv", vehicle_use: "familia", down_payment_declared: 2500 },
    mediaContext: { imageClassifications: ["identity_document", "income_proof_document"] },
    turnCount: 4,
  });
  assert.equal(result.facts.has_id_document, true);
  assert.equal(result.facts.has_income_proof_document, true);
  assert.equal(
    Object.keys(result.facts).some((key) =>
      /license|address|income_amount|document_text/i.test(key),
    ),
    false,
  );
});

test("Sofia uses only the dealer-configured minimum as a down-payment push target", () => {
  const engine = new SofiaConversationEngine({
    ...DEFAULT_SOFIA_POLICY,
    downPaymentRanges: { suv: { min: 5000 } },
  });
  const from1000 = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Tengo 1000",
    priorFacts: { vehicle_category: "suv", vehicle_use: "solo" },
    turnCount: 2,
  });
  assert.match(from1000.response ?? "", /5,000/);
  assert.equal(from1000.facts.down_payment_push_target, 5000);
  const from1500 = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Tengo 1500",
    priorFacts: { vehicle_category: "suv", vehicle_use: "solo" },
    turnCount: 2,
  });
  assert.match(from1500.response ?? "", /5,000/);
  assert.equal(from1500.facts.down_payment_push_target, 5000);
  const accepted = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Sí.",
    priorFacts: from1500.facts,
    turnCount: 3,
  });
  assert.equal(accepted.facts.push_accepted, true);
  assert.equal(accepted.facts.down_payment_accepted, 5000);
});

test("Sofia captures optional facts and uses only the dealer-configured payment target", () => {
  const result = new SofiaConversationEngine({
    ...DEFAULT_SOFIA_POLICY,
    downPaymentRanges: { suv: { min: 2000 } },
  }).processTurn({
    dealerName: "Koons",
    latestMessage:
      "Tengo un Honda 2020 pagado, ya financie antes, llevo 2 años y tengo estados de cuenta.",
    priorFacts: {
      vehicle_category: "suv",
      vehicle_use: "familia",
      down_payment_declared: 2500,
      has_trade_in: true,
      contact_value: "15715550134",
    },
    turnCount: 6,
  });
  assert.equal(result.facts.trade_in_financed, false);
  assert.equal(result.facts.first_time_buyer, false);
  assert.equal(result.facts.employment_months, 24);
  assert.equal(result.facts.has_income_proof, true);
  assert.equal(result.leadLevel, "A");
});

test("Sofia does not confuse family use or a phone area code with qualification facts", () => {
  const engine = new SofiaConversationEngine();
  const family = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "Es para mi familia.",
    priorFacts: { vehicle_category: "suv" },
    turnCount: 2,
  });
  assert.equal(family.facts.vehicle_use, "familia");

  const phone = engine.processTurn({
    dealerName: "Koons",
    latestMessage: "No tengo trade y mi número es 571-555-0134.",
    priorFacts: { vehicle_category: "suv", vehicle_use: "familia", down_payment_declared: 1500 },
    turnCount: 4,
  });
  assert.equal(phone.facts.down_payment_declared, 1500);
  assert.equal(phone.facts.contact_value, "5715550134");
});
