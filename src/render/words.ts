// Amount in words for the printed documents (Playbook 7.6): "One Thousand Two Hundred and Fifty Naira and Fifty Kobo Only".
// Whole kobo as a digit string or bigint in, text out. No floating point anywhere.

const ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen',
  'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion'];

function underThousand(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h > 0) parts.push(`${ONES[h]} Hundred`);
  if (rest > 0) {
    const t = rest < 20 ? ONES[rest] : `${TENS[Math.floor(rest / 10)]}${rest % 10 > 0 ? `-${ONES[rest % 10]}` : ''}`;
    parts.push(h > 0 ? `and ${t}` : t);
  }
  return parts.join(' ');
}

// 0 to 999,999,999,999,999 (the largest document is ten billion naira).
export function numberInWords(n: bigint): string {
  if (n < 0n || n >= 1_000_000_000_000_000n) throw new Error('WORDS_OUT_OF_RANGE');
  if (n === 0n) return ONES[0];
  const groups: number[] = [];
  let rest = n;
  while (rest > 0n) { groups.push(Number(rest % 1000n)); rest /= 1000n; }
  const out: string[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g === 0) continue;
    let words = underThousand(g);
    // "One Million and Five" reads right: a last group under 100 after a bigger group takes "and".
    if (i === 0 && g < 100 && out.length > 0) words = `and ${words}`;
    out.push(SCALES[i] ? `${words} ${SCALES[i]}` : words);
  }
  return out.join(' ');
}

export function nairaInWords(kobo: string | bigint): string {
  let k: bigint;
  if (typeof kobo === 'bigint') k = kobo;
  else if (/^[0-9]{1,18}$/.test(kobo)) k = BigInt(kobo);
  else throw new Error('WORDS_AMOUNT_INVALID');
  if (k < 0n) throw new Error('WORDS_AMOUNT_INVALID');
  const naira = k / 100n;
  const rem = k % 100n;
  if (naira === 0n && rem === 0n) return 'Zero Naira Only';
  const parts: string[] = [];
  if (naira > 0n) parts.push(`${numberInWords(naira)} Naira`);
  if (rem > 0n) parts.push(`${numberInWords(rem)} Kobo`);
  return `${parts.join(' and ')} Only`;
}
