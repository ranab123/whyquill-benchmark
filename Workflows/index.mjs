import * as s1 from './s1-supplier.mjs'
import * as a1 from './a1-approval.mjs'

export const ALDER_DESK_AREAS = [
  'Requests',
  'Inbox',
  'Orders',
  'Suppliers',
  'Inventory',
  'Approvals',
  'Documents',
  'Directory'
]

export const WORKFLOWS = Object.freeze({
  s1,
  a1
})

export function listWorkflows() {
  return Object.values(WORKFLOWS).map(wf => ({
    id: wf.WORKFLOW_ID,
    title: wf.WORKFLOW_TITLE,
    defaultTicketId: wf.DEFAULT_TICKET_ID,
    simulatedTime: wf.SIMULATED_TIME,
    scenarios: [1, 2, 3, 4, 5],
    dispositionSchema: wf.dispositionSchema
  }))
}

export function getWorkflow(id) {
  const wf = WORKFLOWS[String(id || '').toLowerCase()]
  if (!wf) {
    throw Error(`Unknown workflow "${id}". Available workflows: ${Object.keys(WORKFLOWS).join(', ')}`)
  }
  return wf
}

export { s1, a1 }
