import { z } from "zod";

/**
 * Zod shapes for the Zoho CRM v8 responses Tracklibute reads. Unknown fields
 * are ignored; anything we rely on is validated before it reaches the mapper.
 */
const id = z.union([z.number().int(), z.string()]).transform(String);
const nullableStr = z.string().nullable().optional();
const lookup = z
  .object({ id: id, name: nullableStr, email: nullableStr })
  .passthrough()
  .nullable()
  .optional();
const info = z
  .object({
    more_records: z.boolean().optional(),
    page: z.number().optional(),
    next_page_token: z.string().nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

export const zohoTokenSchema = z.object({
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  api_domain: z.string().min(1).optional(),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(),
  /** Zoho reports token errors with HTTP 200 and this field. */
  error: z.string().optional(),
});

export const zohoOrgSchema = z.object({
  org: z
    .array(z.object({ id: id, company_name: nullableStr, iso_code: nullableStr, currency: nullableStr }).passthrough())
    .min(1),
});

export const zohoUsersSchema = z.object({
  users: z
    .array(
      z
        .object({
          id: id,
          email: nullableStr,
          first_name: nullableStr,
          last_name: nullableStr,
          full_name: nullableStr,
          status: nullableStr,
        })
        .passthrough(),
    )
    .nullable()
    .optional()
    .transform((v) => v ?? []),
  info,
});

export const zohoLayoutsSchema = z.object({
  layouts: z
    .array(z.object({ id: id, name: nullableStr, status: nullableStr }).passthrough())
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

const stageMap = z
  .object({
    id: id.optional(),
    display_value: nullableStr,
    actual_value: nullableStr,
    forecast_type: nullableStr,
    sequence_number: z.number().nullable().optional(),
    probability: z.number().nullable().optional(),
  })
  .passthrough();

export const zohoPipelinesSchema = z.object({
  pipeline: z
    .array(
      z
        .object({
          id: id,
          display_value: nullableStr,
          actual_value: nullableStr,
          maps: z.array(stageMap).nullable().optional().transform((v) => v ?? []),
        })
        .passthrough(),
    )
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

export const zohoFieldsSchema = z.object({
  fields: z
    .array(
      z
        .object({
          api_name: z.string(),
          pick_list_values: z.array(stageMap).nullable().optional().transform((v) => v ?? []),
        })
        .passthrough(),
    )
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

export const zohoDealSchema = z
  .object({
    id: id,
    Deal_Name: nullableStr,
    Amount: z.union([z.number(), z.string()]).nullable().optional(),
    Currency: nullableStr,
    Stage: nullableStr,
    Pipeline: lookup,
    Owner: lookup,
    Closing_Date: nullableStr,
    Created_Time: nullableStr,
    Modified_Time: nullableStr,
    Last_Activity_Time: nullableStr,
    Contact_Name: lookup,
    Account_Name: lookup,
  })
  .passthrough();

export const zohoDealsSchema = z.object({
  data: z.array(zohoDealSchema).nullable().optional().transform((v) => v ?? []),
  info,
});

export const zohoContactsSchema = z.object({
  data: z
    .array(
      z
        .object({ id: id, Email: nullableStr, First_Name: nullableStr, Last_Name: nullableStr, Modified_Time: nullableStr })
        .passthrough(),
    )
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

export const zohoAccountsSchema = z.object({
  data: z
    .array(z.object({ id: id, Account_Name: nullableStr, Website: nullableStr, Modified_Time: nullableStr }).passthrough())
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

/** COQL rows for open tasks / upcoming events linked to deals. */
export const zohoActivityRowsSchema = z.object({
  data: z
    .array(
      z
        .object({
          What_Id: lookup,
          Due_Date: nullableStr,
          Start_DateTime: nullableStr,
        })
        .passthrough(),
    )
    .nullable()
    .optional()
    .transform((v) => v ?? []),
  info,
});

export type ZohoDeal = z.infer<typeof zohoDealSchema>;
export type ZohoStageMap = z.infer<typeof stageMap>;
export type ZohoPipeline = z.infer<typeof zohoPipelinesSchema>["pipeline"][number];
export type ZohoUser = z.infer<typeof zohoUsersSchema>["users"][number];
export type ZohoContact = z.infer<typeof zohoContactsSchema>["data"][number];
export type ZohoAccount = z.infer<typeof zohoAccountsSchema>["data"][number];
