// Lets tests import the app's own modules (lib/*.ts) under plain `node --test`: extensionless relative imports and
// the "@/" alias resolve to .ts files, and TypeScript syntax that Node's type stripping rejects (constructor
// parameter properties) is compiled with the project's own `typescript`. Test files import this first, then load
// the modules they test with `await import(...)`, because hooks only apply to imports resolved after registration.
import { register } from "node:module";

register("./ts-loader.mjs", import.meta.url);
