/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as credential from "../credential.js";
import type * as managedCredential from "../managedCredential.js";
import type * as managementApi_impl from "../managementApi/impl.js";
import type * as managementApi_interface from "../managementApi/interface.js";
import type * as oauth from "../oauth.js";
import type * as servers from "../servers.js";
import type * as system from "../system.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  connection: typeof connection;
  connector: typeof connector;
  credential: typeof credential;
  managedCredential: typeof managedCredential;
  "managementApi/impl": typeof managementApi_impl;
  "managementApi/interface": typeof managementApi_interface;
  oauth: typeof oauth;
  servers: typeof servers;
  system: typeof system;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
