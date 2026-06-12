// Ambient declarations for the `$amplify/env/<function>` modules.
//
// Amplify generates these per-function env modules at `ampx` sandbox/deploy
// time (they expose secrets + resource bindings). They don't exist at PR-time
// `tsc --noEmit -p amplify`, so without this stub the backend type-check fails
// with TS2307. At deploy, ampx's generated, fully-typed modules take precedence.
declare module "$amplify/env/period-costs" {
  export const env: any;
}
declare module "$amplify/env/memo-generate" {
  export const env: any;
}
declare module "$amplify/env/github-webhook" {
  export const env: any;
}
declare module "$amplify/env/jira-proxy" {
  export const env: any;
}
declare module "$amplify/env/period-close" {
  export const env: any;
}
declare module "$amplify/env/flux-analysis" {
  export const env: any;
}
declare module "$amplify/env/github-sync" {
  export const env: any;
}
declare module "$amplify/env/dashboard-summary" {
  export const env: any;
}
declare module "$amplify/env/reports-aggregate" {
  export const env: any;
}
