import { documentLanguage, type PreviewDocument } from "./document-preview-context";

export function overviewDocument(path: string, title: string, line = 1): PreviewDocument {
  return { id: `overview:${path}:${line}`, path, title, language: documentLanguage(path),
    code: "", loadFromDisk: true, startLine: line };
}
