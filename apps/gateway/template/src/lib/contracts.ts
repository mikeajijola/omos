export type Json = Record<string, unknown>;
export type Provenance = "declared" | "observed" | "inferred" | "derived";
export interface GraphNode {
  id: string;
  organisationId: string;
  kind: string;
  subtype?: string;
  externalId?: string;
  title: string;
  content: Json;
  source: string;
  sourceActorId?: string;
  createdAt: string;
  updatedAt: string;
  observedAt?: string;
  validFrom?: string;
  validTo?: string;
  importance?: number;
  confidence?: number;
  visibilityScope: string;
  metadata: Json;
}
export interface GraphEdge {
  id: string;
  organisationId: string;
  fromNodeId: string;
  toNodeId: string;
  type: string;
  weight: number;
  confidence: number;
  provenance: Provenance;
  judgementId?: string;
  createdAt: string;
  updatedAt: string;
  metadata: Json;
}
export interface GraphEvent {
  id: string;
  organisationId: string;
  runId?: string;
  sessionId?: string;
  actorNodeId?: string;
  eventType: string;
  payload: Json;
  timestamp: string;
  timeContext?: { timezone: string; revision: number; updatedAt: string };
  graphNodeId: string;
}
export type NodeInput = Partial<GraphNode> & Pick<GraphNode, "kind" | "title">;
export type EdgeInput = Partial<GraphEdge> &
  Pick<GraphEdge, "fromNodeId" | "toNodeId" | "type" | "provenance">;
export interface GraphNodeScan {
  kind?: string;
  communityId?: string;
  afterId?: string;
  limit?: number;
  excludeKinds?: string[];
}
export interface GraphEdgeScan {
  nodeId?: string;
  direction?: "incoming" | "outgoing" | "both";
  type?: string;
  provenance?: Provenance;
  minConfidence?: number;
  afterId?: string;
  limit?: number;
  excludeKinds?: string[];
}
export interface GraphStore {
  organisationId: string;
  scanNodes(filter?: GraphNodeScan): Promise<GraphNode[]>;
  scanEdges(filter?: GraphEdgeScan): Promise<GraphEdge[]>;
  createNode(input: NodeInput): Promise<GraphNode>;
  updateNode(id: string, patch: Partial<GraphNode>): Promise<GraphNode>;
  getNode(id: string): Promise<GraphNode | null>;
  listNodes(filter?: {
    projection?: "company";
    kind?: string;
    search?: string;
    /** Exact indexed content fields, applied before wallet checks/pagination. */
    content?: {
      sessionId?: string;
      turnId?: string;
      workId?: string;
      conversationId?: string;
    };
    /** Legacy runtime work lookups; always require content.sessionId. */
    pendingRequestId?: string;
    toolCallId?: string;
    limit?: number;
    offset?: number;
  }): Promise<GraphNode[]>;
  appendEvent(
    input: Omit<
      GraphEvent,
      "id" | "organisationId" | "timestamp" | "graphNodeId"
    >,
  ): Promise<GraphEvent>;
  listEvents(limit?: number): Promise<GraphEvent[]>;
  createEdge(input: EdgeInput): Promise<GraphEdge>;
  updateEdge(id: string, patch: Partial<GraphEdge>): Promise<GraphEdge>;
  queryEdges(filter?: {
    withinNodeIds?: string[];
    activeOnly?: boolean;
    nodeId?: string;
    provenance?: Provenance;
    limit?: number;
  }): Promise<GraphEdge[]>;
  neighbours(id: string): Promise<GraphNode[]>;
  traverse(id: string, depth?: number): Promise<GraphNode[]>;
  searchCandidates(query: string, limit?: number): Promise<GraphNode[]>;
  persistEmbedding(
    nodeId: string,
    vector: number[],
    model: string,
  ): Promise<void>;
  searchEmbeddings(
    vector: number[],
    limit?: number,
    model?: string,
  ): Promise<{ node: GraphNode; score: number }[]>;
  writeStructuralMetadata(nodeId: string, metadata: Json): Promise<void>;
  transaction<T>(fn: (store: GraphStore) => Promise<T>): Promise<T>;
}
export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  /** Embed stored content, including page visuals when the provider supports them. */
  embedNode?(node: GraphNode): Promise<number[]>;
  model: string;
}
export interface RelationshipResult {
  candidateNodeId: string;
  related: boolean;
  relationshipType: string;
  direction: "outgoing" | "incoming";
  confidence: number;
  weight: number;
  explanation: string;
  evidence: string[];
  metadata?: Json;
}
export interface RelationshipJudge {
  evaluate(input: {
    sourceNode: GraphNode;
    candidateNodes: GraphNode[];
    context: Json;
  }): Promise<RelationshipResult[]>;
}
export interface ModelProvider {
  generate(input: {
    system: string;
    prompt: string;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
}
export interface CapabilityDefinition {
  id: string;
  name: string;
  description: string;
  desiredState: string;
  actors: string[];
  providers: string[];
  evidenceRequirements: string[];
  health: string;
}
export type AuthorityDecision =
  | "automatic"
  | "approval_required"
  | "human_only";
export interface PolicyEvaluation {
  decision: AuthorityDecision;
  ruleId: string;
  reason: string;
  passed: boolean;
}
export interface Evidence {
  id: string;
  title: string;
  source: string;
  verified: boolean;
  observedAt: string;
  metadata: Json;
}
export interface CapabilityExecution {
  id: string;
  capabilityId: string;
  status: WorkItem["status"];
  evidence: Evidence[];
}
export interface ChannelEnvelope {
  organisationId: string;
  userId: string;
  channel: string;
  externalConversationId: string;
  externalMessageId: string;
  content: string;
  attachments: Json[];
  timestamp: string;
  metadata: Json;
}
export type ComponentKind =
  | "narrative"
  | "metric"
  | "metric_grid"
  | "status"
  | "progress"
  | "chart"
  | "table"
  | "list"
  | "timeline"
  | "checklist"
  | "approval"
  | "form"
  | "artifact"
  | "graph"
  | "evidence"
  | "diff"
  | "file"
  | "code"
  | "log_stream"
  | "alert"
  | "source_list"
  | "task"
  | "plan"
  | "capability"
  | "person"
  | "integration"
  | "empty_state";
export interface GeneratedUIComponent {
  id: string;
  component: ComponentKind;
  title: string;
  data: Json;
}
export interface WorkItem {
  id: string;
  title: string;
  intent: string;
  desiredState: Json;
  status:
    | "planned"
    | "running"
    | "waiting"
    | "approval_required"
    | "blocked"
    | "completed"
    | "failed";
  owner: string;
  actors: string[];
  capabilities: string[];
  plan: string[];
  steps: { label: string; status: string }[];
  approvals: string[];
  evidence: string[];
  evidencePaths?: string[];
  outcomes: string[];
  blockers: string[];
  createdAt: string;
  completedAt?: string;
  conversationId: string;
  graphReferences: string[];
}
export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  downloadUrl: string;
  extractionStatus: "ready" | "truncated" | "empty" | "failed";
  pageCount?: number;
  visualCount?: number;
  visualStatus?: "ready" | "partial" | "failed" | "not_applicable";
}
export interface ChatRecord {
  attachments?: ChatAttachment[];
  id: string;
  role: "user" | "assistant";
  text: string;
  components: GeneratedUIComponent[];
  createdAt: string;
  workId?: string;
}
export interface SessionIdentity {
  contextSessionId?: string;
  contextWalletId?: string;
  contextEpoch?: number;
  organisationId: string;
  userId: string;
  name: string;
  role: "owner" | "org_admin" | "user_admin" | "auditor" | "admin" | "member";
  demo: boolean;
  avatarUrl?: string | null;
  adminHost?: string;
}
export const DEMO_ORG = "acme-demo";
