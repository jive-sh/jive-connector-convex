import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("backendHostConvex", {
  env: {
    // Seals each connection's credential. Unset, nothing connects and nothing is opened.
    CONNECTION_KEY: v.optional(v.string()),
    // Unset, Convex itself. Tests name a fake on this machine; any other address must be HTTPS.
    CONVEX_MANAGEMENT_API_URL: v.optional(v.string()),
    // Unset, Convex's sign-in server. Tests name a fake on this machine; any other address must be HTTPS.
    CONVEX_AUTH_URL: v.optional(v.string()),
  },
});
