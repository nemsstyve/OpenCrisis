import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceRoot = new URL('../src/', import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code !== 'ERR_MODULE_NOT_FOUND' ||
        !context.parentURL?.startsWith(sourceRoot.href) ||
        !/^\.{1,2}\//.test(specifier) ||
        /\.[a-zA-Z0-9]+$/.test(specifier)
      ) {
        throw error;
      }

      const candidate = new URL(
        specifier + '.ts',
        context.parentURL
      );

      if (
        !candidate.href.startsWith(sourceRoot.href) ||
        !existsSync(fileURLToPath(candidate))
      ) {
        throw error;
      }

      return nextResolve(candidate.href, context);
    }
  },
});
