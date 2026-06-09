import { generateClient } from "aws-amplify/data";
import type { Schema } from "../amplify/data/resource";

// Typed Amplify Data client (Cognito userPool auth). Replaces the Prisma client
// from the pre-workbench app. Usage:
//   client.models.Project.list()
//   client.models.JiraTicket.create({ ... })
export const client = generateClient<Schema>();
