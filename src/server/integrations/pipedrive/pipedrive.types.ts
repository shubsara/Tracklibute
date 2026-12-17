import { z } from "zod";

/**
 * Zod shapes for the Pipedrive responses Tracklibute reads (API v2, plus v1
 * for users, which has no v2 endpoint). Unknown fields are ignored; anything
 * we rely on is validated before it reaches the mapper.
 */
const id = z.union([z.number().int(), z.string()]).transform(String);
const nullableId = z.union([z.number().int(), z.string()]).nullable().optional().transform((v) => (v === null || v === undefined ? null : String(v)));
const nullableStr = z.string().nullable().optional();

const additionalData = z
  .object({ next_cursor: z.string().nullable().optional() })
  .passthrough()
  .nullable()
  .optional();

const v2List = <T extends z.ZodType>(item: T) =>
  z.object({ success: z.boolean().optional(), data: z.array(item).nullable().transform((v) => v ?? []), additional_data: additionalData });

export const pipedriveTokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  expires_in: z.number().int().positive(),
  api_domain: z.string().min(1),
});

export const pipedriveMeSchema = z.object({
  success: z.boolean().optional(),
  data: z
    .object({
      id: id,
      company_id: nullableId,
      company_domain: nullableStr,
    })
    .passthrough(),
});

export const pipedriveUsersSchema = z.object({
  success: z.boolean().optional(),
  data: z
    .array(
      z.object({
        id: id,
        name: nullableStr,
        email: nullableStr,
        active_flag: z.boolean().optional(),
      }),
    )
    .nullable()
    .transform((v) => v ?? []),
});

export const pipedrivePipelinesSchema = v2List(
  z.object({ id: id, name: nullableStr, order_nr: z.number().optional(), is_deleted: z.boolean().optional() }),
);

export const pipedriveStagesSchema = v2List(
  z.object({
    id: id,
    name: nullableStr,
    pipeline_id: id,
    order_nr: z.number().optional(),
    deal_probability: z.number().nullable().optional(),
    is_deleted: z.boolean().optional(),
  }),
);

export const pipedriveDealSchema = z.object({
  id: id,
  title: nullableStr,
  owner_id: nullableId,
  person_id: nullableId,
  org_id: nullableId,
  pipeline_id: nullableId,
  stage_id: nullableId,
  value: z.number().nullable().optional(),
  currency: nullableStr,
  add_time: nullableStr,
  update_time: nullableStr,
  status: nullableStr,
  is_deleted: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  close_time: nullableStr,
  won_time: nullableStr,
  lost_time: nullableStr,
  expected_close_date: nullableStr,
  next_activity_date: nullableStr,
  last_activity_id: nullableId,
  last_incoming_mail_time: nullableStr,
  last_outgoing_mail_time: nullableStr,
});
export type PipedriveDeal = z.infer<typeof pipedriveDealSchema>;
export const pipedriveDealsSchema = v2List(pipedriveDealSchema);

export const pipedrivePersonsSchema = v2List(
  z.object({
    id: id,
    name: nullableStr,
    first_name: nullableStr,
    last_name: nullableStr,
    update_time: nullableStr,
    is_deleted: z.boolean().optional(),
    emails: z
      .array(z.object({ value: nullableStr, primary: z.boolean().optional() }))
      .nullable()
      .optional(),
  }),
);
export type PipedrivePerson = z.infer<typeof pipedrivePersonsSchema>["data"][number];

export const pipedriveOrganizationsSchema = v2List(
  z.object({
    id: id,
    name: nullableStr,
    update_time: nullableStr,
    is_deleted: z.boolean().optional(),
    website: nullableStr,
  }),
);
export type PipedriveOrganization = z.infer<typeof pipedriveOrganizationsSchema>["data"][number];

export const pipedriveActivitiesSchema = v2List(
  z.object({
    id: id,
    deal_id: nullableId,
    done: z.boolean().optional(),
    due_date: nullableStr,
    due_time: nullableStr,
    marked_as_done_time: nullableStr,
  }),
);
export type PipedriveActivity = z.infer<typeof pipedriveActivitiesSchema>["data"][number];
