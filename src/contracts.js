import { z } from 'zod';

export const eventId = z.string().regex(/^evt_[a-z0-9_]{1,60}$/);
export const candidateId = z.string().regex(/^candidate_[a-z0-9_]{1,48}$/);
export const callId = z.string().regex(/^mock_call_evt_[a-z0-9_]{1,60}$/);
const fixturePhone = z.string().regex(/^\+120255501[0-9]{2}$/);
export const callback = z.strictObject({
  event_id: eventId,
  event_type: z.literal('candidate.callback_requested'),
  occurred_at: z.iso.datetime({ offset: true }),
  data: z.strictObject({ candidate_id: candidateId })
});

export const fixtureNumber = '+12025550100';
export const fixtureAssistant = '000000000000000000000001';
const context = z.strictObject({ event_id: eventId, candidate_id: candidateId });
export const callRequest = z.strictObject({
  customer_number: fixturePhone,
  customer_name: z.string().trim().min(1).max(200),
  assigned_number: z.literal(fixtureNumber).optional(),
  assistant_id: z.literal(fixtureAssistant).optional(),
  additional_data: context
}).refine(x => Boolean(x.assistant_id) !== Boolean(x.assigned_number), {
  message: 'Supply exactly one fixture assistant_id or assigned_number.'
});
export const callResponse = z.object({
  simulated: z.literal(true),
  success: z.literal(true),
  data: z.object({
    id: callId, status: z.literal('initiated'), provider: z.literal('local-simulator'),
    assistant_number: z.literal(fixtureNumber), customer_number: fixturePhone,
    additional_data: context
  })
});
export const lookupArgs = z.strictObject({ candidate_id: candidateId });
export const updateArgs = z.strictObject({ event_id: eventId, candidate_id: candidateId, call_id: callId });
export const candidate = z.object({
  candidate_id: candidateId, first_name: z.string(), last_name: z.string(),
  email: z.email(), phone: fixturePhone, last_event_id: eventId.nullable(),
  last_call_id: callId.nullable(), call_status: z.literal('initiated').nullable(),
  routed_at: z.iso.datetime().nullable(), routing_result: z.literal('routed').nullable()
});
export const lookupResult = z.object({ simulated: z.literal(true), candidate });
export const updateResult = z.object({
  simulated: z.literal(true), event_id: eventId, candidate_id: candidateId,
  call_id: callId, routed_at: z.iso.datetime(), written: z.boolean()
});

export class GatewayError extends Error {
  constructor(status, code, options) {
    super(code, options);
    this.status = status;
    this.code = code;
  }
}
