/**
 * TEST-SANDBOX tooling (`@cassidys/payments/sandbox`): scripts and tests only. The hub's
 * runtime code may not import this entry point (boundary lint + probe), so no route can
 * ever make a reader present a test card.
 */
export { presentSandboxTestCard } from './stripe-simulator';
