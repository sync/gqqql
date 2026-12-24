# Maintaining the fork

`main` follows upstream. The `dblechoc` branch adds our changes, one commit
each, and this directory in a commit of its own. Source packages keep their
`@gqqql/*` names, so a change can go upstream as it is.

- `node fork/build.mjs` builds the packages and bundles them into `fork/dist`.
  The build fails unless `package.json` lists every entry of every package
  except the shim and the builder.
- `node fork/check.mjs` packs the build and installs the tarball in an empty
  project. It typechecks and loads every entry, runs the README example, then
  runs the upstream suites against the installed files. Suites that import
  private source stay out, since they would load a second copy of it, and so do
  five tests that spy on an entry's export, which a bundle calls directly. The
  ordinary `pnpm test` covers those. Pass a tarball or a published version to
  check that instead.
- `npm publish <tarball> --access public --tag latest` publishes the tarball that
  the check printed. npm asks for a tag because `-fork.N` counts as a prerelease.
  A published version cannot be replaced.

A version is the upstream version plus `-fork.N`. List every difference from
upstream in the README.
