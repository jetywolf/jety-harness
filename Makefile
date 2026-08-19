.PHONY: install build test check run chat serve doctor eval clean package

install:
	npm install

build:
	npm run build

test:
	npm test

check:
	npm run check

run: build
	node dist/src/cli/main.js run "$(MESSAGE)" --config $${CONFIG:-omni.config.json}

chat: build
	node dist/src/cli/main.js chat --config $${CONFIG:-omni.config.json}

serve: build
	node dist/src/cli/main.js serve --config $${CONFIG:-omni.config.json}

doctor: build
	node dist/src/cli/main.js doctor --config $${CONFIG:-omni.config.json}

eval: build
	node dist/src/cli/main.js eval examples/evals/smoke.json --config examples/minimal.config.json

clean:
	npm run clean

package: check
	bash scripts/package.sh
