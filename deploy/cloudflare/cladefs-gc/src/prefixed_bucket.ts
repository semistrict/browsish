// An R2 bucket binding seen from one prefix of it, as if that prefix were the bucket's root.
//
// cladefs's collector owns the root of the bucket it is given. browsish keeps its cladefs bucket at
// `cladefs/` of a bucket that also holds other objects (legacy profile archives, recordings), so the
// collector is given this view: every key it names is under the prefix, and nothing else is listed.
// It covers what the collector's R2 bridge calls: get, head, list, put and delete.

function stripKey(prefix: string, key: string): string {
  if (!key.startsWith(prefix)) {
    throw new Error(`R2 returned ${key}, outside ${prefix}`);
  }
  return key.slice(prefix.length);
}

/** `obj` as the view names it: its key without the prefix. */
function viewed<T extends R2Object>(prefix: string, obj: T): T {
  const key = stripKey(prefix, obj.key);
  return new Proxy(obj, {
    get(target, prop) {
      if (prop === "key") return key;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function prefixedBucket(bucket: R2Bucket, prefix: string): R2Bucket {
  if (!prefix.endsWith("/") || prefix.startsWith("/")) {
    throw new Error(`Bucket prefix ${JSON.stringify(prefix)} must end with "/" and not start with one`);
  }
  const full = (key: string) => `${prefix}${key}`;

  const view = {
    async head(key: string) {
      const obj = await bucket.head(full(key));
      return obj && viewed(prefix, obj);
    },

    async get(key: string, options?: R2GetOptions) {
      const obj = await bucket.get(full(key), options);
      return obj && viewed(prefix, obj);
    },

    async put(
      key: string,
      value: Parameters<R2Bucket["put"]>[1],
      options?: R2PutOptions,
    ) {
      const obj = await bucket.put(full(key), value, options);
      return obj && viewed(prefix, obj);
    },

    async delete(keys: string | string[]) {
      await bucket.delete(Array.isArray(keys) ? keys.map(full) : full(keys));
    },

    async list(options?: R2ListOptions) {
      const listing = await bucket.list({
        ...options,
        prefix: full(options?.prefix ?? ""),
        ...(options?.startAfter !== undefined ? { startAfter: full(options.startAfter) } : {}),
      });
      return {
        ...listing,
        objects: listing.objects.map((obj) => viewed(prefix, obj)),
        delimitedPrefixes: listing.delimitedPrefixes.map((p) => stripKey(prefix, p)),
      };
    },
  };
  // The collector calls no other method; one that does fails loudly rather than escaping the view.
  return view as unknown as R2Bucket;
}
