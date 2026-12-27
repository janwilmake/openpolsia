// A company's Stripe account with 11 apps that use it: the "payments with
// 11 apps" test of company-move-test.ts, in its own process.
process.env.OP_PART = "many";
await import("./company-move-test");
