export type TransferUiState =
  | "idle"
  | "uploading"
  | "upload_complete"
  | "receiving"
  | "success"
  | "invalid_code"
  | "expired"
  | "rate_limited"
  | "network_error";

export interface FileMeta {
  name: string;
  size: number;
  mimeType: string;
}

export interface CreatedTransferResponse {
  code: string;
  shareUrl: string;
  expiresAt: string;
  oneTime: boolean;
}

export interface RetrievedTransferResponse {
  code: string;
  text?: string;
  fileMeta?: FileMeta;
  downloadUrl?: string;
  expiresAt: string;
  oneTime: boolean;
}
