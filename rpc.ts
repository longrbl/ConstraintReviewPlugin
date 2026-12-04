import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const
const object = { type: "object", additionalProperties: true } as const
const id = { type: "string", minLength: 1, maxLength: 100 } as const
const revision = { type: "integer", minimum: 0 } as const
const model = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      properties: {
        providerID: { type: "string", minLength: 1, maxLength: 200 },
        id: { type: "string", minLength: 1, maxLength: 200 },
        variant: { type: "string", minLength: 1, maxLength: 100 },
      },
      required: ["providerID", "id"], additionalProperties: false,
    },
  ],
} as const

// 库操作没有项目或会话键；审查请求只临时携带目标会话。
export const PlanReview = Rpc.define({
  id: "apple.plan-review",
  methods: {
    catalog: { input: empty, output: object },
    models: { input: empty, output: object },
    details: {
      input: {
        type: "object", properties: { sessionID: id, runID: id },
        required: ["sessionID"], additionalProperties: false,
      },
      output: object,
    },
    handoff: {
      input: {
        type: "object", properties: { sessionID: id, runID: id },
        required: ["sessionID", "runID"], additionalProperties: false,
      },
      output: object,
    },
    inputState: {
      input: {
        type: "object", properties: { sessionID: id },
        required: ["sessionID"], additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { locked: { type: "boolean" }, runID: id, until: revision },
        required: ["locked"], additionalProperties: false,
      },
    },
    save: {
      input: {
        type: "object",
        properties: {
          revision, model,
          constraint: {
            type: "object",
            properties: {
              id, expectedVersion: revision,
              name: { type: "string", minLength: 1, maxLength: 100 },
              summary: { type: "string", maxLength: 300 },
              text: { type: "string", minLength: 10, maxLength: 24000 },
            },
            required: ["name", "text"], additionalProperties: false,
          },
        },
        required: ["revision", "model"], additionalProperties: false,
      },
      output: object,
    },
    remove: {
      input: {
        type: "object", properties: { revision, constraintID: id, expectedVersion: revision },
        required: ["revision", "constraintID", "expectedVersion"], additionalProperties: false,
      },
      output: object,
    },
    decideProposal: {
      input: {
        type: "object", properties: { revision, constraintID: id, proposalID: id, accept: { type: "boolean" } },
        required: ["revision", "constraintID", "proposalID", "accept"], additionalProperties: false,
      },
      output: object,
    },
    importConstraints: {
      input: {
        type: "object",
        properties: { path: { type: "string", minLength: 1, maxLength: 1000 } },
        required: ["path"], additionalProperties: false,
      },
      output: object,
    },
    review: {
      input: {
        type: "object",
        properties: {
          sessionID: id, mode: { enum: ["code", "context"] }, constraintID: id, constraintsVersion: revision,
        },
        required: ["sessionID", "mode"], additionalProperties: false,
      },
      output: object,
    },
    cancel: {
      input: {
        type: "object", properties: { sessionID: id, runID: id },
        required: ["sessionID", "runID"], additionalProperties: false,
      },
      output: object,
    },
  },
  events: { changed: { schema: object }, result: { schema: object } },
})
