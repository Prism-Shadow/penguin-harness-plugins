/**
 * This repository's own policy, beside the manifest vocabulary the shared package checks
 * (`@prismshadow/penguin-plugin-index`): who maintains the index.
 */

/**
 * GitHub handles that may merge changes to any manifest, including transferring a
 * plugin to new owners. Everyone else may only touch manifests they are listed in.
 */
export const INDEX_MAINTAINERS = ["Myriad-Dreamin"];
