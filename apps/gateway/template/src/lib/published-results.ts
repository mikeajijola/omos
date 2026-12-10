export interface ResultRecord {
  id: string;
  complete?: boolean;
  source_path?: string;
  revision?: string;
  data?: {
    task: string;
    status: string;
    summary?: string;
    receipt?: string;
  };
}
export interface PublishedResult extends ResultRecord {
  data: {
    task: string;
    status: "published";
    summary: string;
    receipt: string;
  };
}
const receiptPath = /^acceptances\/[A-Za-z0-9_.-]+\.json$/;

export function publishedResults(records: ResultRecord[], task: string) {
  return records.filter(
    (record): record is PublishedResult =>
      record.complete !== false &&
      record.data?.task === task &&
      record.data.status === "published" &&
      typeof record.data.summary === "string" &&
      typeof record.data.receipt === "string" &&
      receiptPath.test(record.data.receipt),
  );
}

export function boundedPublicationReferences(records: ResultRecord[]) {
  return records.filter(
    (record) =>
      record.complete === false &&
      typeof record.source_path === "string" &&
      receiptPath.test(record.source_path),
  );
}

export function mergePublishedResults(
  previous: PublishedResult[],
  next: PublishedResult[],
) {
  return [
    ...new Map([...previous, ...next].map((row) => [row.id, row])).values(),
  ];
}

export function publishedResultsUrl(offset: number, revision?: string) {
  return `/api/native/records?${new URLSearchParams({
    entity: "omos_result",
    offset: String(offset),
    ...(revision ? { revision } : {}),
  })}`;
}
