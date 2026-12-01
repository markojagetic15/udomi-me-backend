// `?q=a&q=b` arrives as an array (and `?q[x]=1` as an object): take the first
// string, so services never call string methods on something else.
export const queryString = (v: unknown): string | undefined => {
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === 'string' ? first : undefined;
};
