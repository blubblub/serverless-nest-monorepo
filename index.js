'use strict';

const { spawn } = require('child_process');
const fs = require('fs');

// App names become path segments and argv, never a shell string.
const NEST_APP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertNestApp(nestApp) {
  if (typeof nestApp !== 'string') {
    throw new Error('Invalid nestApp');
  }
  const name = nestApp.trim();
  if (!NEST_APP_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid nestApp: use a single name made of letters, numbers, dots, underscores, or hyphens');
  }
  return name;
}

// Split on whitespace, honoring single and double quotes. No shell expansion.
function splitArgs(value) {
  if (value == null || value === '') return [];
  if (typeof value !== 'string') {
    throw new Error('Command arguments must be a string');
  }
  const args = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw new Error('Command arguments have an unmatched quote');
  }
  if (current) args.push(current);
  return args;
}

function finish(child, name) {
  return new Promise((resolve, reject) => {
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => console.log(data));
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', data => console.log(data));
    }
    child.on('error', error => reject(error));
    child.on('close', exitCode => {
      console.log('Exit code:', exitCode);
      if (exitCode !== 0) {
        reject(new Error(`${name} exited with code ${exitCode}`));
        return;
      }
      resolve(exitCode);
    });
  });
}

function runNest(args) {
  return finish(spawn('nest', args, {
    shell: false,
    stdio: ['inherit', 'pipe', 'pipe'],
  }), 'nest');
}

function spawnServerless(args) {
  return finish(spawn('serverless', args, {
    shell: false,
    stdio: ['inherit', 'pipe', 'pipe'],
  }), 'serverless');
}

function removeSymlink(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(`Refusing to remove ${filePath} because it is not a symlink`);
  }
  fs.unlinkSync(filePath);
}

class ServerlessMonorepo {
  constructor(serverless, options) {
    // Set it up.
    this.serverless = serverless;
    this.options = options;
    this.pluginName = 'serverless-nest-monorepo';

    // Set commands
    this.commands = {
      mono: {
        usage: 'Build & Run Serverless on NestJS app from monorepo',
        lifecycleEvents: ['run'],
        options: {
          // Define the '--function' option with the '-f' shortcut
          nestApp: {
            usage: 'Nest App to run',
            shortcut: 'na',
            required: true,
            type: 'string', // Possible values: 'string', 'boolean', 'multiple'
          },
          command: {
            usage: 'Serverless command to be passed',
            shortcut: 'cmd',
            required: true,
            type: 'string', // Possible values: 'string', 'boolean', 'multiple'
          },
          dev: {
            usage: 'Run nestjs in watch mode',
            shortcut: '',
            required: false,
            type: 'boolean', // Possible values: 'boolean'
          },
          extra: {
            usage: 'Serverless options',
            shortcut: '',
            required: false,
            type: 'string', // Possible values: 'string', 'boolean', 'multiple'
          },
        },
      }
    }

    // Set hooks.
    this.hooks = {
      'initialize': () => this.init(options),
      'before:mono:run': async () => {
        // Before my command runs
        //console.log('okb');

        await this.buildNest(options);
        await this.bootstrapServerless(options);

        try {
          await this.runServerless(options);
        }
        catch (error) {
          // TODO: Display error
          this.log(error);
        }
      },
      'after:mono:run': async () => {
        await this.clean(options);
      },
      'mono:run': () => async () => {
      }
    };
  }

  init(options) {
    this.log(`Serverless NestJS Monorepo Plugin Initialized for: ${options.nestApp}`);
  }

  log(msg) {
    this.serverless.cli.log(msg, this.pluginName);
  }

  async buildNest(options) {
    const nestApp = assertNestApp(options.nestApp);
    this.log(`Building Nest app: ${nestApp}...`);
    if (options.dev) {
      // nest start --watch stays running, so do not block the serverless command on it.
      const child = spawn('nest', ['start', nestApp, '--watch'], {
        shell: false,
        stdio: 'inherit',
      });
      child.on('error', error => this.log(error));
      this.log(`Nest app ${nestApp} build finished in watch mode.`);
    } else {
      await runNest(['build', nestApp]);
      this.log(`Nest app ${nestApp} build finished.`);
    }
  }

  async bootstrapServerless(options) {
    const nestApp = assertNestApp(options.nestApp);
    if (this.serverless.configurationInput.useDotenv) {
      const envPath = `apps/${nestApp}/.env`;
      this.log(`Using dotEnv environment from ${envPath}`);
      fs.symlinkSync(envPath, '.env');
    }

    const configPath = `apps/${nestApp}/serverless.yml`;
    this.log(`Using serverless configuration from ${configPath}`);
    fs.symlinkSync(configPath, `serverless-${nestApp}.tmp.yml`);
  }

  async runServerless(options) {
    const nestApp = assertNestApp(options.nestApp);
    const commandArgs = splitArgs(options.command);
    if (commandArgs.length === 0) {
      throw new Error('Invalid command');
    }
    const args = [
      ...commandArgs,
      '--config',
      `serverless-${nestApp}.tmp.yml`,
      ...splitArgs(options.extra),
    ];

    this.log(`Running: serverless ${args.join(' ')}`);
    await spawnServerless(args);
  }

  async clean(options) {
    const nestApp = assertNestApp(options.nestApp);
    if (this.serverless.configurationInput.useDotenv) {
      this.log(`Using dotEnv environment from apps/${nestApp}/.env, cleaning up .env`);
      removeSymlink('.env');
    }

    const link = `serverless-${nestApp}.tmp.yml`;
    this.log(`Cleaning up: ${link}`);
    removeSymlink(link);
  }
}

module.exports = ServerlessMonorepo;
