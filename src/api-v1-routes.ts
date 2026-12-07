// SPDX-License-Identifier: AGPL-3.0-only
import { monitorCollection, versionedDestinationsPath } from "./create-receipts";

const monitorResource = monitorCollection + "/:id";
const destinationResource = versionedDestinationsPath + "/:id";

export const v1Routes = {
  readStatus: ["GET", "/api/v1/status"],
  readMonitor: ["GET", monitorResource],
  createMonitor: ["POST", monitorCollection],
  updateMonitor: ["PATCH", monitorResource],
  deleteMonitor: ["DELETE", monitorResource],
  listDestinations: ["GET", versionedDestinationsPath],
  createDestination: ["POST", versionedDestinationsPath],
  readDestination: ["GET", destinationResource],
  updateDestination: ["PATCH", destinationResource],
  deleteDestination: ["DELETE", destinationResource],
} as const;
