# APEX Sample App

A small project used to demonstrate and test the APEX PACKAGE pipeline.

```
src/main.js        entry point (JavaScript)
src/lib/greeter.js local module linked into the package
config/app.json    JSON config → .ajson
assets/theme.xml   XML theme  → .AML
assets/logo.svg    binary resource
styles/main.css    minified CSS resource
tests/             excluded from production packages
.env               excluded (secrets policy)
package.json       only name/version/dependencies survive → .ajson
```

Build it:

```bash
echo '{"email":"you@example.com","password":"password123"}' > /dev/null  # (see server README for accounts)
apex-package build examples/sample-app.zip --out /tmp/sample.apex
apex-package verify /tmp/sample.apex
apex-package runtime /tmp/sample.apex
```
