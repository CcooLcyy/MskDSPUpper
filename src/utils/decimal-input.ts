const DECIMAL_TEXT_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?)(\d+))?$/;
const MAX_DECIMAL_INPUT_LENGTH = 4096;
const MAX_DECIMAL_INTEGER_DIGITS = 100n;
const MAX_DECIMAL_EXPONENT = 100000n;

export const toDecimalInputText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
};

export const getDecimalTextError = (value: unknown, label: string): string | undefined => {
  if (typeof value !== 'string' || !value) return `${label} 不能为空`;
  if (value.length > MAX_DECIMAL_INPUT_LENGTH) return `${label} 文本过长`;

  const match = DECIMAL_TEXT_PATTERN.exec(value);
  if (!match) return `${label} 必须是完整十进制数，可使用科学计数法且不能包含空白`;

  const integerPart = match[2] ?? '';
  const fractionalPart = match[3] ?? match[4] ?? '';
  const exponentMagnitudeText = (match[6] ?? '0').replace(/^0+/, '') || '0';
  if (exponentMagnitudeText.length > 6 || BigInt(exponentMagnitudeText) > MAX_DECIMAL_EXPONENT) {
    return `${label} 的科学计数法指数绝对值不能超过 100000`;
  }

  const significantDigits = `${integerPart}${fractionalPart}`.replace(/^0+/, '');
  if (!significantDigits) return undefined;

  const exponentMagnitude = BigInt(exponentMagnitudeText);
  const exponent = match[5] === '-' ? -exponentMagnitude : exponentMagnitude;
  const integerDigits = BigInt(significantDigits.length) + exponent - BigInt(fractionalPart.length);
  if (integerDigits > MAX_DECIMAL_INTEGER_DIGITS) return `${label} 的整数部分最多 100 位`;
  return undefined;
};

export const isDecimalTextZero = (value: string): boolean => {
  const match = DECIMAL_TEXT_PATTERN.exec(value);
  if (!match) return false;
  const digits = `${match[2] ?? ''}${match[3] ?? match[4] ?? ''}`;
  return digits.length > 0 && [...digits].every((digit) => digit === '0');
};

/** 指令中超出 Decimal20 精度的非零数字不能在确认前被悄悄舍入。先用 getDecimalTextError 校验格式。 */
export const isExactDecimal20 = (value: string): boolean => {
  const match = DECIMAL_TEXT_PATTERN.exec(value);
  if (!match) return false;
  const fraction = match[3] ?? match[4] ?? '';
  const digits = (match[2] ?? '') + fraction;
  const exponent = Number((match[5] ?? '') + (match[6] ?? '0'));
  return !/[1-9]/.test(digits.slice(Math.max(0, digits.length - fraction.length + exponent + 20)));
};

export const toLegacyDecimalNumber = (value: string): number => Number(value);

export const roundDecimalUnitsHalfAway = (magnitude: bigint, divisor: bigint): bigint => {
  const quotient = magnitude / divisor;
  return (magnitude % divisor) * 2n >= divisor ? quotient + 1n : quotient;
};

export const parseDecimal20Units = (value: string, label: string): bigint => {
  const error = getDecimalTextError(value, label);
  if (error) throw new Error(error);

  const match = DECIMAL_TEXT_PATTERN.exec(value);
  if (!match) throw new Error(`${label}必须是完整十进制数`);
  const fractionalPart = match[3] ?? match[4] ?? '';
  const digits = `${match[2] ?? ''}${fractionalPart}`.replace(/^0+/, '') || '0';
  const magnitude = BigInt(digits);
  if (magnitude === 0n) return 0n;

  const exponentMagnitude = BigInt(match[6] ?? '0');
  const exponent = match[5] === '-' ? -exponentMagnitude : exponentMagnitude;
  const shift = exponent - BigInt(fractionalPart.length) + 20n;
  const units = shift >= 0n
    ? magnitude * 10n ** shift
    : -shift > BigInt(digits.length) ? 0n : roundDecimalUnitsHalfAway(magnitude, 10n ** -shift);
  return match[1] === '-' ? -units : units;
};

export const formatDecimal20Units = (units: bigint, label: string): string => {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(21, '0');
  const integerPart = digits.slice(0, -20);
  if (integerPart.length > 100) throw new Error(`${label}的整数部分最多 100 位`);
  const fractionalPart = digits.slice(-20).replace(/0+$/, '');
  return `${negative ? '-' : ''}${integerPart}${fractionalPart ? `.${fractionalPart}` : ''}`;
};
