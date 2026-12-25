// @ref LLP 0011#variable-and-argument-adaptation
export type Branch<I, C, O> = {
  items: readonly I[];
  context: C;
  contexts?: readonly C[];
  keys?: readonly string[];
  finish?: (items: O[]) => O;
};

type Frame<I, C, O> = { step: Branch<I, C, O>; source: I; output: O[] };

export function foldLists<I, C, O>(
  input: I,
  context: C,
  read: (
    input: I,
    context: C,
    inList: boolean,
    stack: readonly Frame<I, C, O>[],
  ) => Branch<I, C, O> | { value: O } | undefined,
  finish: (items: O[], source: I) => O,
): O | undefined {
  const stack: Frame<I, C, O>[] = [];
  for (;;) {
    const step = read(input, context, stack.length !== 0, stack);
    if (!step) return;

    let result: O;
    if ('value' in step) result = step.value;
    else if (!step.items.length) result = step.finish ? step.finish([]) : finish([], input);
    else {
      stack.push({ step, source: input, output: [] });
      context = step.contexts ? step.contexts[0] : step.context;
      input = step.items[0];
      continue;
    }
    while (stack.length) {
      const { step, source, output } = stack[stack.length - 1];
      const index = output.push(result);
      if (index < step.items.length) {
        input = step.items[index];
        context = step.contexts ? step.contexts[index] : step.context;
        break;
      }
      stack.pop();
      result = step.finish ? step.finish(output) : finish(output, source);
    }

    if (!stack.length) return result;
  }
}
