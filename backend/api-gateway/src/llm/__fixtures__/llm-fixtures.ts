import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import { zodOutput } from '../llm.types';

/** Test-only key: obviously fake, and searched for in every leak check. */
export const FAKE_API_KEY = 'sk-ant-test-0000-DO-NOT-LEAK-0000';

export const AnswerSchema = z.object({ answer: z.string().min(1).max(50), confidence: z.enum(['low', 'high']) }).strict();
export const answerOutput = zodOutput('answer', AnswerSchema);

export const REQUEST = {
    system: 'You answer chess questions from the facts given.',
    user: 'FACTS: {"played":"g4"}',
    output: answerOutput,
};

export function message(overrides: Partial<BetaMessage> & { text?: string } = {}): BetaMessage {
    const { text = JSON.stringify({ answer: 'Qh4#', confidence: 'high' }), ...rest } = overrides;
    return {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [
            { type: 'thinking', thinking: '', signature: 'sig' },
            { type: 'text', text, citations: null },
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        stop_details: null,
        usage: {
            input_tokens: 420,
            output_tokens: 80,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 0,
            iterations: null,
        },
        ...rest,
    } as unknown as BetaMessage;
}
