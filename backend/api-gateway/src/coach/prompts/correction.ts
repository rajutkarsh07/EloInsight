import { describeViolations, Violation } from '../domain/grounding.guard';

/**
 * Text appended to the user prompt for the single validation retry. It
 * names what was wrong (schema paths and rules, or grounding violations);
 * it never contains user input, and only short fragments of the model's
 * own reply (a move token or the label of a stated score).
 */
export const CORRECTION_VERSION = 1;

const FOOTER = 'Answer again from the same facts, following every rule. Return only the JSON object.';

export function schemaCorrection(issues: string[]): string {
    const lines = issues.slice(0, 10).map((i) => `- ${i.slice(0, 160)}`);
    return `Your previous answer did not match the required JSON schema:\n${lines.join('\n') || '- the reply was not a JSON object'}\n${FOOTER}`;
}

export function groundingCorrection(violations: Violation[]): string {
    return `${describeViolations(violations)}\n${FOOTER}`;
}

export function withCorrection(user: string, correction: string): string {
    return `${user}\n\n${correction}`;
}
