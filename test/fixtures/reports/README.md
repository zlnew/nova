# Report fixtures

Real output, kept small enough to read: `junit.xml` is what `node --test
--test-reporter=junit` wrote for a throwaway project whose tests carry acceptance-criterion
and test ids in their names, and `go-test.json` is what `go test -json` wrote for a throwaway
module with three packages, one of which does not compile.

Both were cut down before they were kept: absolute paths, the machine's host name and stack
frames are removed, and one failure body was shortened. Nothing else was rewritten, so the
shapes the readers must survive — a suite around its cases, cases outside any suite, comments,
an escaped `>` in an attribute value, interleaved packages, subtests, a skipped test, a package
that fails to build — are the ones these tools really produce.

A malformed, truncated or oversized report is built in the test that needs it, because such a
file is easier to read as one string than as a fixture.
