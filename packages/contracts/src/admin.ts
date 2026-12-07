export interface TaxRulePackageDto {
  readonly id: string;
  readonly taxYear: number;
  readonly version: string;
  readonly effectiveDate: string;
  readonly progressiveScaleBrackets: number;
  readonly splittingMethodEnabled: boolean;
  readonly standardDeductionFrais: string;
  readonly primaryResidenceMortgageCap: string;
  readonly specialExpensesForfait: string;
  readonly legalSourceUrls: readonly string[];
  readonly packageChecksum: string;
  readonly status: 'ACTIVE' | 'DRAFT' | 'DEPRECATED';
}

export interface FormMappingDto {
  readonly id: string;
  readonly formCode: string;
  readonly taxYear: number;
  readonly version: string;
  readonly boxMappings: readonly {
    readonly boxNumber: string;
    readonly fieldName: string;
    readonly description: string;
  }[];
}

export interface ModelDefinitionDto {
  readonly id: string;
  readonly displayName: string;
  readonly providerType: 'LOCAL' | 'PRIVATE_CLOUD' | 'HOSTED' | 'CUSTOM_PUBLIC';
  readonly modelIdentifier: string;
  readonly capabilities: readonly ('TEXT' | 'VISION' | 'EMBEDDING' | 'RERANKING')[];
  readonly permittedDataClass: 'PUBLIC' | 'SYNTHETIC' | 'REDACTED_CUSTOMER' | 'CUSTOMER_DOCUMENT';
  readonly hostingRegion: string;
  readonly status: 'ACTIVE' | 'CANARY' | 'DISABLED';
  readonly healthy: boolean;
  readonly endpointUrl?: string;
  readonly apiKeyMasked?: string;
  readonly isCustom?: boolean;
  readonly runtimeKind?: 'IN_PROCESS' | 'HTTP_ENDPOINT';
  readonly statusDetail?: string;
  readonly latencyMs?: number;
  readonly lastTestedAt?: string;
}

export interface CreateModelDto {
  readonly displayName: string;
  readonly providerType: 'LOCAL' | 'PRIVATE_CLOUD' | 'HOSTED' | 'CUSTOM_PUBLIC';
  readonly modelIdentifier: string;
  readonly capabilities: readonly ('TEXT' | 'VISION' | 'EMBEDDING' | 'RERANKING')[];
  readonly permittedDataClass: 'PUBLIC' | 'SYNTHETIC' | 'REDACTED_CUSTOMER' | 'CUSTOMER_DOCUMENT';
  readonly hostingRegion: string;
  readonly endpointUrl?: string;
  readonly apiKey?: string;
  readonly status?: 'ACTIVE' | 'CANARY' | 'DISABLED';
  readonly autoAssignRoutes?: boolean;
}

export interface DiscoverModelsDto {
  readonly modelId?: string;
  readonly endpointUrl: string;
  readonly apiKey?: string;
}

export interface DiscoveredModelEntry {
  readonly id: string;
  readonly supportsVisionHint: boolean;
}

export interface DiscoverModelsResultDto {
  readonly success: boolean;
  readonly latencyMs: number;
  readonly models: readonly DiscoveredModelEntry[];
  readonly message: string;
}

export interface AssignModelRoutesResultDto {
  readonly modelId: string;
  readonly updatedTasks: readonly string[];
  readonly skippedTasks: readonly { readonly taskName: string; readonly reason: string }[];
}

export interface UpdateModelDto {
  readonly displayName?: string;
  readonly providerType?: 'LOCAL' | 'PRIVATE_CLOUD' | 'HOSTED' | 'CUSTOM_PUBLIC';
  readonly modelIdentifier?: string;
  readonly capabilities?: readonly ('TEXT' | 'VISION' | 'EMBEDDING' | 'RERANKING')[];
  readonly permittedDataClass?: 'PUBLIC' | 'SYNTHETIC' | 'REDACTED_CUSTOMER' | 'CUSTOMER_DOCUMENT';
  readonly hostingRegion?: string;
  readonly endpointUrl?: string;
  readonly apiKey?: string;
  readonly status?: 'ACTIVE' | 'CANARY' | 'DISABLED';
  readonly healthy?: boolean;
}

export interface TestModelConnectionDto {
  readonly modelId?: string;
  readonly endpointUrl?: string;
  readonly modelIdentifier?: string;
  readonly apiKey?: string;
  readonly prompt?: string;
}

export interface TestModelConnectionResultDto {
  readonly success: boolean;
  readonly latencyMs: number;
  readonly statusCode: number;
  readonly message: string;
  readonly sampleResponse?: string;
  readonly resolvedModel?: string;
  readonly timestamp: string;
}

export interface UpdateModelRouteDto {
  readonly primaryModelId: string;
  readonly fallbackModelIds: readonly string[];
  readonly promptVersion?: string;
  readonly outputSchemaVersion?: string;
  readonly timeoutMs?: number;
  readonly maxDataClass?: string;
  readonly activeRolloutPercentage?: number;
}

export interface ModelRouteDto {
  readonly id: string;
  readonly taskName: string;
  readonly primaryModelId: string;
  readonly fallbackModelIds: readonly string[];
  readonly promptVersion: string;
  readonly outputSchemaVersion: string;
  readonly timeoutMs: number;
  readonly maxDataClass: string;
  readonly activeRolloutPercentage: number;
}

export type EvaluationDatasetName = 'luxembourg-core-text' | 'luxembourg-core-vision';

export interface RunEvaluationDto {
  readonly modelId: string;
  readonly datasetName?: EvaluationDatasetName;
}

export interface EvaluationRunDto {
  readonly id: string;
  readonly modelId: string;
  readonly modelDisplayName?: string;
  readonly datasetName: string;
  readonly totalExamples: number;
  readonly exactMatchRate: number;
  readonly schemaValidRate: number;
  readonly hallucinationRate: number;
  readonly avgLatencyMs: number;
  readonly evaluationDate: string;
  readonly passedThreshold: boolean;
}

export interface AdminOverviewDto {
  readonly serviceHealth: 'HEALTHY' | 'DEGRADED';
  readonly activeTaxYears: readonly number[];
  readonly registeredModelsCount: number;
  readonly activeRoutesCount: number;
  readonly totalWorkspaces: number;
  readonly totalAuditEvents: number;
}

export interface TaxDeadlineDto {
  readonly id: string;
  readonly taxYear: number;
  readonly code: 'FILING_WINDOW_OPEN' | 'FILING_DEADLINE_LEGAL' | 'MYGUICHET_ELECTRONIC_DEADLINE' | 'ASSESSMENT_FOLLOWUP';
  readonly name: string;
  readonly deadlineDate: string;
  readonly description: string;
  readonly officialSourceUrl: string;
}

