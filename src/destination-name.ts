// SPDX-License-Identifier: AGPL-3.0-only
import * as z from "zod/v4";

export const destinationNameInput = z.string().refine(value => {
  const name = value.trim();
  return name.length > 0 && name.length <= 120 && !/[\r\n]/.test(name);
}).describe("Trimmed to a single line of 1 to 120 characters.");
