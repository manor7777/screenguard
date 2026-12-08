UUID := screenguard@manor7777.github.io
DEST := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

.PHONY: schemas pack install link clean
schemas:
	@true

# Build the zip that can be installed with gnome-extensions
pack: schemas
	gnome-extensions pack --force .
	@echo "built $(UUID).shell-extension.zip"

install: pack
	gnome-extensions install --force $(UUID).shell-extension.zip
	@echo "Log out and back in, then: gnome-extensions enable $(UUID)"

# Developer install: symlink this checkout into the extensions directory
link: schemas
	ln -sfn $(CURDIR) $(DEST)

clean:
	rm -f *.zip schemas/gschemas.compiled
