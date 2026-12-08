UUID = resource-monitor@jasey.io
BUNDLE = $(UUID).shell-extension.zip

.PHONY: test pack install clean

test:
	mkdir -p tests/.schemas
	glib-compile-schemas --targetdir=tests/.schemas src/schemas
	gjs -m tests/sampler.test.js

pack:
	gnome-extensions pack src --force --extra-source=sampler.js --extra-source=sensors.js --extra-source=icons

install: pack
	gnome-extensions install --force $(BUNDLE)

clean:
	rm -rf $(BUNDLE) tests/.schemas
