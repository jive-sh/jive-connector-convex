import { defineApp } from "convex/server";
import { v } from "convex/values";
import backendHostConvex from "jive-connector-convex/convex.config.js";

const app = defineApp({
  env: {
    CONNECTION_KEY: v.optional(v.string()),
    CONVEX_MANAGEMENT_API_URL: v.optional(v.string()),
    CONVEX_AUTH_URL: v.optional(v.string()),
  },
});
app.use(backendHostConvex, {
  env: {
    CONNECTION_KEY: app.env.CONNECTION_KEY,
    CONVEX_MANAGEMENT_API_URL: app.env.CONVEX_MANAGEMENT_API_URL,
    CONVEX_AUTH_URL: app.env.CONVEX_AUTH_URL,
  },
});

export default app;
