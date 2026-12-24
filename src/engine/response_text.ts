/** Collects the complete answer of a model, for the saved responses. Covers chat/completions and Responses. */

/** Safety net against a runaway stream; far above any real answer. */
export const MAX_SAVED_CHARS = 4_000_000;

interface ToolCall {
  name: string;
  arguments: string;
}

function render(text: string, calls: ToolCall[]): string {
  const parts = text ? [text] : [];
  for (const c of calls) parts.push(`${c.name}(${c.arguments})`);
  return parts.join('\n\n').slice(0, MAX_SAVED_CHARS);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
}

/** Text and tool calls of a complete (non streaming) response. */
export function answerOf(res: any): string {
  const message = res?.choices?.[0]?.message;
  if (message) {
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    return render(contentText(message.content), calls.map((c: any) => ({ name: c?.function?.name || '', arguments: c?.function?.arguments || '' })));
  }
  if (Array.isArray(res?.output)) {
    const text = res.output.map((o: any) => contentText(o?.content)).filter(Boolean).join('\n\n');
    const calls = res.output.filter((o: any) => o?.type === 'function_call');
    return render(text, calls.map((o: any) => ({ name: o.name || '', arguments: o.arguments || '' })));
  }
  if (typeof res?.output_text === 'string') return render(res.output_text, []);
  return render(contentText(res?.content), []);
}

/** Rebuilds the answer from the events of a stream. */
export class AnswerCollector {
  private chunks: string[] = [];
  private size = 0;
  private calls = new Map<string, ToolCall>();

  addText(text: string): void {
    if (!text || this.size >= MAX_SAVED_CHARS) return;
    this.chunks.push(text);
    this.size += text.length;
  }

  private addCall(id: string, name: string, args: string): void {
    const call = this.calls.get(id) ?? { name: '', arguments: '' };
    call.name += name;
    if (this.size < MAX_SAVED_CHARS) {
      call.arguments += args;
      this.size += args.length;
    }
    this.calls.set(id, call);
  }

  addToolEvents(event: any): void {
    const calls = event?.choices?.[0]?.delta?.tool_calls;
    if (Array.isArray(calls)) {
      for (const c of calls) this.addCall(String(c?.index ?? 0), c?.function?.name || '', c?.function?.arguments || '');
    }
    // Responses API: the finished item carries the whole call
    if (event?.type === 'response.output_item.done' && event.item?.type === 'function_call') {
      this.addCall(String(event.item.id ?? event.output_index ?? this.calls.size), event.item.name || '', event.item.arguments || '');
    }
  }

  toString(): string {
    return render(this.chunks.join(''), [...this.calls.values()]);
  }
}
