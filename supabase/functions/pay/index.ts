// pay: the payment service. Logic and rules: handler.ts. How to use it: docs/CONNECT_AN_APP.md.
import { handler } from "./handler.ts";

Deno.serve(handler);
