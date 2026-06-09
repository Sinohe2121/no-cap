import { defineFunction } from "@aws-amplify/backend";

/**
 * bamboohr — proxies the BambooHR directory API (employee import preview) and
 * imports selected employees as Developers. Ported from
 * src/app/api/integrations/bamboohr. Credentials live in GlobalConfig
 * (bamboo_subdomain / bamboo_api_key), read at runtime — no secret() needed.
 * Can't run in the browser (CORS/Basic-auth). Exposed as `bambooHr(action,rows)`.
 */
export const bamboohr = defineFunction({
  name: "bamboohr",
  timeoutSeconds: 30,
  memoryMB: 512,
});
