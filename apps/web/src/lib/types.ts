/** Canonical tender document as shipped by the pipeline (data/indexes/search-docs.json.gz). */

export interface EvidenceChunk {
  doc: string;
  page?: number | null;
  heading?: string;
  text: string;
}

export interface AICitation {
  document_title: string;
  page?: number | null;
  section?: string | null;
  quote: string;
}

export interface EhmFitVerdict {
  verdict: "BID" | "REVIEW" | "NO-BID";
  score: number;
  category: string;
  reasons: string[];
  eligibility_notes: string[];
}

export interface CommercialClauses {
  estimated_value: string;
  emd: string;
  tender_fee: string;
  pbg: string;
  turnover_requirement: string;
  experience_requirement: string;
  bid_validity: string;
}

export interface JvConsortiumInfo {
  status: "Allowed" | "Not Allowed" | "Not Specified";
  summary: string;
  clause_quote?: string | null;
  document_title?: string | null;
  page?: number | null;
}

export interface AuthorityContacts {
  contact_name?: string | null;
  email?: string | null;
  phone?: string | null;
  submission_address?: string | null;
  document_title?: string | null;
  page?: number | null;
}

export interface RequiredDocumentItem {
  name: string;
  requirement_type: "Mandatory" | "Conditional";
  condition_note?: string | null;
  page?: number | null;
  filename?: string | null;
}

export type RecommendationTier = "MUST_FILE" | "MAY_FILE" | "LOW_FIT";

export interface ScorePillarItem {
  key: string;
  label: string;
  score: number;
  max_score: number;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface CompletedProjectItem {
  title: string;
  domain: string;
  value_lakhs: number;
}

export interface VerticalsAndKeywords {
  verticals: string[];
  keywords: string[];
}

export interface TicketSizeRange {
  min_lakhs: number;
  max_lakhs: number;
  max_emd_lakhs: number;
}

export interface TenderAIAnalysis {
  tender_id: string;
  mode: "llm" | "offline";
  model: string;
  generated_at: string;
  executive_summary: string;
  ehm_fit_verdict: EhmFitVerdict;
  fit_score: number;
  recommendation_tier: RecommendationTier;
  score_breakdown: ScorePillarItem[];
  matched_keywords: string[];
  eligibility_gaps: string[];
  jv_consortium: JvConsortiumInfo;
  authority_contacts: AuthorityContacts;
  mandatory_eligibility: string[];
  commercial_clauses: CommercialClauses;
  commercial_risks: string[];
  required_documents: RequiredDocumentItem[];
  answer_to_question?: string | null;
  citations: AICitation[];
}

export interface EvidenceCitation {
  document_title: string;
  page?: number | null;
  clause?: string | null;
  quote?: string | null;
}

export interface EvidenceField {
  value: string;
  confidence: number;
  citation?: EvidenceCitation | null;
}

export interface AISummary {
  opportunity?: EvidenceField;
  buyer?: EvidenceField;
  contract_value?: EvidenceField;
  deadline?: EvidenceField;
  eligibility?: EvidenceField[];
  critical_clauses?: EvidenceField[];
  overall_confidence?: number;
}

export interface EligibilityRequirement {
  requirement: string;
  operator?: string | null;
  value?: string | null;
  period?: string | null;
  mandatory?: boolean;
  source_page?: number | null;
  source_clause?: string | null;
  confidence?: number;
}

export interface RiskFlag {
  label: "INFO" | "REVIEW" | "IMPORTANT" | "CRITICAL";
  risk: string;
  basis: string;
}

export interface TenderDoc {
  id: string;
  title: string | null;
  description?: string | null;
  authority: string | null;
  state: string | null;
  district?: string | null;
  city?: string | null;
  category: string | null;
  ehm_category?: string | null;
  type: string | null;
  value: number | null;
  value_estimated_from_emd?: boolean;
  emd: number | null;
  fee?: number | null;
  also_seen_on?: { source: string; url?: string; tender_number?: string | null }[];
  published_at: string | null;
  closing_at: string | null;
  pre_bid_meeting_at?: string | null;
  /** detail shard only (not in the search index) */
  opening_at?: string | null;
  status: string;
  source: string;
  portal?: string;
  ref: string | null;
  tender_number: string | null;
  url: string;
  first_seen_at: string;
  /** last time the pipeline observed the tender on its portal (ISO); absent in older datasets */
  last_seen_at?: string | null;
  /** pipeline emits `source_url`; legacy/dev fixtures used `url` */
  documents?: {
    title: string;
    source_url?: string | null;
    url?: string | null;
    local_url?: string | null;
    category?: string | null;
    file_size?: number | null;
    type?: string | null;
  }[];
  evidence_chunks?: EvidenceChunk[];
  extracted_eligibility?: {
    prequalification_text?: string | null;
    experience_requirement_text?: string | null;
    turnover_requirement_text?: string | null;
  } | null;
  changes?: { detected_at: string; field: string; summary: string }[];
  corrigenda_count: number;
  award?: { winning_bidder?: string | null; award_value?: number | null } | null;
  ai?: {
    summary?: AISummary | null;
    eligibility?: { requirements?: EligibilityRequirement[]; exemptions_noted?: string[] } | null;
    risk?: { flags?: RiskFlag[] } | null;
  };
  /** present only on dev fixture data */
  _fixture?: boolean;
}

export interface SourceHealth {
  name?: string;
  region?: string;
  policy_notes?: string | null;
  last_issue?: string | null;
  status: string;
  last_success?: string | null;
  last_attempt?: string | null;
  discovered_last_run?: number | null;
  new_last_run?: number | null;
  changed_last_run?: number | null;
  http_failures_total?: number;
  parser_failures_total?: number;
  latency_ms?: number | null;
  parser_version?: string | null;
}

export interface DatasetManifest {
  generated_at: string;
  total_tenders: number;
  shards: { source: string; file: string; count: number; sha256: string }[];
}

export type BidStatus = "Awarded" | "Lost" | "Pending" | "Tech Rejected";

export interface IsolatedEligibilityPayload {
  tender_id: string;
  estimated_value: string;
  estimated_value_amount?: number | null;
  emd: string;
  emd_amount?: number | null;
  turnover: string;
  turnover_normalized?: string;
  turnover_amount?: number | null;
  experience: string;
  msme_flag: boolean;
  startup_flag: boolean;
  msme_summary?: string | null;
  jv_consortium: JvConsortiumInfo;
  qualifications: { text: string; page?: number | null; doc?: string | null }[];
  chunks_count: number;
  extracted_eligibility?: TenderDoc["extracted_eligibility"];
  documents?: TenderDoc["documents"];
  evidence_chunks?: EvidenceChunk[];
  uploaded_filename?: string;
  pages_extracted?: number;
}

export interface BidRecord {
  id: string;
  tender_id?: string | null;
  tender_title: string;
  organisation: string;
  state?: string | null;
  portal?: string | null;
  value_lakhs: number;
  status: BidStatus;
  l1_winner?: string | null;
  award_date?: string | null;
  created_at: string;
  source?: "manual" | "tender_action" | "profile_seed";
}

export interface TrackedCompany {
  id: string;
  name: string;
  state?: string | null;
  category?: string | null;
  gstin?: string | null;
  is_own_company?: boolean;
  notes?: string | null;
  tracked_bids?: BidRecord[];
  created_at: string;
}

export interface CompanySearchResult {
  id: string;
  name: string;
  state?: string | null;
  category?: string | null;
  gstin?: string | null;
  is_own_company: boolean;
  is_tracked: boolean;
  notes?: string | null;
  bid_count: number;
  awarded_count: number;
  win_rate: number;
  total_awarded_lakhs: number;
  bids: BidRecord[];
}
