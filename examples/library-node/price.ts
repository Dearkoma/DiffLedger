export function getPrice(id: number): { id: number; price: number } {
  const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
  if (!Number.isFinite(id) || id < 0) throw new RangeError('invalid id');
  if (id === 0) throw new Error(variant === 'changed' ? 'unknown product v2' : 'unknown product');
  return { id, price: variant === 'changed' ? 120 : 100 };
}
