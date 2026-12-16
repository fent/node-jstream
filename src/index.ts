import { Transform } from 'node:stream';
import clarinet from 'clarinet';

// @types/clarinet requires a chunk, but clarinet treats it as optional.
declare module 'clarinet' {
  interface CStream {
    end(chunk?: string): void;
  }
}

type PathComparator = JStream.PathComparator;
type Path = JStream.Path;
type JsonRecord = JStream.JsonRecord;
type JsonContainer = JStream.JsonContainer;

/**
 * Compare a key against a string, Number, RegExp, Boolean, or Function.
 */
const match = (key: string | number, comparator: PathComparator): boolean => {
  switch (typeof comparator) {
    case 'string':
    case 'number':
      return key === comparator;

    case 'boolean':
      return comparator;

    case 'function':
      return comparator(key);

    case 'object': {
      // Global and sticky RegExps keep state between calls.
      comparator.lastIndex = 0;
      const matched = comparator.test(String(key));
      comparator.lastIndex = 0;
      return matched;
    }
  }
};

/**
 * Assign to a container without letting a `__proto__` key change its prototype.
 */
const setValue = (
  obj: JsonContainer,
  key: string | number,
  value: unknown,
): void => {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  (obj as JsonRecord)[key] = value;
};

class JStream extends Transform {
  static JStream = JStream;
  static default = JStream;

  public parser: clarinet.CStream;
  private _hasContent = false;

  constructor(path?: Path) {
    super({ objectMode: true });

    this.parser = clarinet.createStream();
    const parser = this.parser;

    const objStack: (JsonContainer | null)[] = [];
    const keyStack: (string | number)[] = [];
    const inArrayStack: boolean[] = [];

    let currObj: JsonContainer | null = null;
    let currKey: string | number = 'root';
    let inArray = false;
    let depth = 0;

    if (path) {
      // Check path types.
      if (!Array.isArray(path)) {
        throw new TypeError('`path` must be an array');
      }
      for (let i = 0, len = path.length; i < len; i++) {
        const p = path[i];
        if (
          typeof p !== 'string' &&
          typeof p !== 'number' &&
          typeof p !== 'boolean' &&
          typeof p !== 'function' &&
          !(p instanceof RegExp)
        ) {
          throw new TypeError('`path` object not supported');
        }
      }

      const pathLen = path.length;
      let skipDepth = 0;

      const openContainer = (opensArray: boolean, firstKey?: string) => {
        if (skipDepth > 0) {
          skipDepth++;
          return;
        }

        // Above the target depth, skip subtrees that don't match the path.
        if (depth > 0 && depth <= pathLen && !match(currKey, path[depth - 1])) {
          if (inArray) (currKey as number)++;
          skipDepth = 1;
          return;
        }

        let nextObj: JsonContainer | null = null;
        if (depth >= pathLen) {
          nextObj = opensArray ? [] : {};
          if (currObj !== null) {
            setValue(currObj, currKey, nextObj);
          }
        }

        objStack[depth] = currObj;
        keyStack[depth] = inArray ? (currKey as number) + 1 : currKey;
        inArrayStack[depth] = inArray;
        depth++;

        currObj = nextObj;
        currKey = opensArray ? 0 : (firstKey ?? currKey);
        inArray = opensArray;
      };

      const closeContainer = () => {
        if (skipDepth > 0) {
          skipDepth--;
          return;
        }

        const closed = currObj;
        depth--;
        currObj = objStack[depth];
        currKey = keyStack[depth];
        inArray = inArrayStack[depth];

        if (depth === pathLen) {
          this.push(closed);
        }
      };

      parser.on('key', (key: string) => {
        if (skipDepth === 0) currKey = key;
      });

      parser.on('value', (value: unknown) => {
        if (skipDepth > 0) return;

        if (currObj !== null) {
          setValue(currObj, currKey, value);
        } else if (
          value !== null &&
          depth === pathLen &&
          match(currKey, path[pathLen - 1])
        ) {
          this.push(value);
        }
        if (inArray) (currKey as number)++;
      });

      parser.on('openobject', (key?: string) => openContainer(false, key));
      parser.on('openarray', () => openContainer(true));
      parser.on('closeobject', closeContainer);
      parser.on('closearray', closeContainer);
    } else {
      const openContainer = (opensArray: boolean, firstKey?: string) => {
        // Don't retain a root array in memory; emit its elements individually.
        const nextObj: JsonContainer | null =
          depth === 0 && opensArray ? null : opensArray ? [] : {};
        if (currObj !== null && nextObj !== null) {
          setValue(currObj, currKey, nextObj);
        }

        objStack[depth] = currObj;
        keyStack[depth] = inArray ? (currKey as number) + 1 : currKey;
        inArrayStack[depth] = inArray;
        depth++;

        currObj = nextObj;
        currKey = opensArray ? 0 : (firstKey ?? currKey);
        inArray = opensArray;
      };

      const closeContainer = () => {
        const closed = currObj;
        depth--;
        currObj = objStack[depth];
        currKey = keyStack[depth];
        inArray = inArrayStack[depth];

        if (closed !== null && (depth === 0 || (depth === 1 && inArray))) {
          this.push(closed);
        }
      };

      parser.on('key', (key: string) => {
        currKey = key;
      });

      parser.on('value', (value: unknown) => {
        if (currObj !== null) {
          setValue(currObj, currKey, value);
        } else if (value !== null) {
          // Inside a root array: emit primitive elements directly.
          this.push(value);
        }
        if (inArray) (currKey as number)++;
      });

      parser.on('openobject', (key?: string) => openContainer(false, key));
      parser.on('openarray', () => openContainer(true));
      parser.on('closeobject', closeContainer);
      parser.on('closearray', closeContainer);
    }

    parser.on('error', (err: Error) => {
      this.readable = false;
      (this as { writable: boolean }).writable = false;
      parser.emit = () => false;
      this.emit('error', err);
    });

    parser.on('end', this.push.bind(this, null));
  }

  // Expose `MAX_BUFFER_LENGTH` from parsing module.
  static get MAX_BUFFER_LENGTH(): number {
    return clarinet.MAX_BUFFER_LENGTH;
  }

  static set MAX_BUFFER_LENGTH(val: number) {
    (clarinet as { MAX_BUFFER_LENGTH: number }).MAX_BUFFER_LENGTH = val;
  }

  /**
   * Ends the parser so it can report truncated input.
   */
  override _flush(callback: (err?: Error | null) => void): void {
    // An empty or whitespace-only stream is not a truncated document.
    if (this._hasContent) {
      this.parser.end();
    }
    callback();
  }

  /**
   * Writes to the parser.
   */
  override _transform(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (err?: Error | null) => void,
  ): void {
    if (!this._hasContent) {
      this._hasContent = /\S/.test(chunk.toString());
    }
    (
      this.parser as unknown as { write: (chunk: Buffer | string) => void }
    ).write(chunk);
    callback(null);
  }
}

namespace JStream {
  export type PathComparator =
    | string
    | number
    | boolean
    | RegExp
    | ((key: string | number) => boolean);

  export type Path = PathComparator[];

  export type JsonRecord = Record<string | number, unknown>;
  export type JsonContainer = JsonRecord | unknown[];
}

// Statically recognizable exports for Node.js cjs-module-lexer (ESM named import support)
module.exports = JStream;
module.exports.default = JStream;
module.exports.JStream = JStream;

export = JStream;
