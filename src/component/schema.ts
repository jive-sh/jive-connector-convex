import { defineSchema } from "convex/server";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

// The component's own tables; an installing app can't read them, and a credential is stored only sealed.
export default defineSchema({ ...connectionTables, deviceSignIns: deviceSignInTable });
