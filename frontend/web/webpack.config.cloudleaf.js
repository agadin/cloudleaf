// Cloudleaf production/dev webpack config.
//
// Derived from upstream services/web/webpack.config.js + webpack.config.prod.js
// (both kept verbatim next to this file for reference). Differences:
//  - entry points restricted to the pages Cloudleaf serves
//  - output goes to frontend/dist (served by the Worker as static assets)
//  - pyodide / highlight.js copies dropped (python-runner, docs page removed)
//  - writefull rules dropped (module absent)
//  - socket.io 0.9 client copied to /socket.io/socket.io.js
//  - public/ statics (favicons, img) copied into dist
//  - tr_TR hunspell dictionary not copied (36 MB > 25 MiB asset limit)
//  - symbol-recognition model.ort replaced by an empty stub (29.6 MB > the
//    25 MiB Workers static asset limit); handwriting recognition shows its
//    "unavailable" state.
const path = require('node:path')
const fs = require('node:fs')
const webpack = require('webpack')
const CopyPlugin = require('copy-webpack-plugin')
const { WebpackAssetsManifest } = require('webpack-assets-manifest')
const MiniCssExtractPlugin = require('mini-css-extract-plugin')
const TerserPlugin = require('terser-webpack-plugin')
const CssMinimizerPlugin = require('css-minimizer-webpack-plugin')
const {
  LezerGrammarCompilerPlugin,
} = require('./webpack-plugins/lezer-grammar-compiler')

const PackageVersions = require('./app/src/infrastructure/PackageVersions.js')
const invalidateBabelCacheIfNeeded = require('./frontend/macros/invalidate-babel-cache-if-needed')
const Settings = require('@overleaf/settings')

invalidateBabelCacheIfNeeded()

const isProd = process.env.NODE_ENV !== 'development'
const DIST = path.resolve(__dirname, '../dist')

// Entry points Cloudleaf serves (see worker/src/pages).
const entryPoints = {
  'main-style': './frontend/stylesheets/main-style.scss',
  bootstrap: './frontend/js/bootstrap.ts',
  'ide-detached': './frontend/js/ide-detached.ts',
  marketing: './frontend/js/marketing.ts',
  'pages/ide': './frontend/js/pages/ide.tsx',
  'pages/project-list': './frontend/js/pages/project-list.tsx',
  'pages/user/settings': './frontend/js/pages/user/settings.tsx',
  'pages/token-access': './frontend/js/pages/token-access.tsx',
  // Cloudleaf settings view (/settings), frontend/PATCHES.md
  'pages/cloudleaf-settings': './frontend/js/pages/cloudleaf-settings.tsx',
  'modules/template-gallery/pages/template-gallery':
    './modules/template-gallery/frontend/js/pages/template-gallery.tsx',
  'modules/template-gallery/pages/template':
    './modules/template-gallery/frontend/js/pages/template.tsx',
}

function getModuleDirectory(moduleName) {
  try {
    return path.dirname(require.resolve(`${moduleName}/package.json`))
  } catch (err) {
    throw new Error(`could not find Node module: ${moduleName}`, { cause: err })
  }
}

const mathjaxDir = getModuleDirectory('mathjax')
const pdfjsDir = getModuleDirectory('pdfjs-dist')
const dictionariesDir = getModuleDirectory('@overleaf/dictionaries')
const socketIoClientDir = getModuleDirectory('socket.io-client')

const vendorDir = path.join(__dirname, 'frontend/js/vendor')
const cloudleafModulesDir = path.resolve(__dirname, '../cloudleaf-modules')
const modelStub = path.join(__dirname, 'config/empty-model.ort')

if (require('mathjax/package.json').version !== PackageVersions.version.mathjax) {
  throw new Error('"mathjax" version de-synced from PackageVersions.js')
}
if (
  require('@overleaf/dictionaries/package.json').version !==
  PackageVersions.version.dictionaries
) {
  throw new Error('"@overleaf/dictionaries" version de-synced')
}

const babelLoader = {
  loader: 'babel-loader',
  options: {
    cacheDirectory: path.join(__dirname, '.cache/babel-loader'),
    configFile: path.join(__dirname, './babel.config.cjs'),
  },
}

module.exports = {
  mode: isProd ? 'production' : 'development',
  devtool: isProd ? false : 'eval-cheap-module-source-map',
  entry: entryPoints,
  output: {
    path: DIST,
    publicPath: '/',
    workerPublicPath: '/',
    filename: 'js/[name]-[contenthash].js',
    clean: true,
  },
  // Silence size hints: this is an editor bundle.
  performance: { hints: false },
  optimization: {
    splitChunks: { chunks: 'all' },
    runtimeChunk: { name: 'runtime' },
    minimizer: isProd
      ? [
          new TerserPlugin({
            terserOptions: {
              keep_classnames: /(Error|Exception)$/,
              keep_fnames: /(Error|Exception)$/,
            },
          }),
          new CssMinimizerPlugin({
            minimizerOptions: {
              preset: ['default', { mergeLonghand: false }],
            },
          }),
        ]
      : [],
  },
  module: {
    rules: [
      {
        test: /\.([jt]sx?|[cm][jt]s)$/,
        exclude: [
          /node_modules\/(?!(react-dnd|chart\.js|@uppy|pdfjs-dist|react-resizable-panels)\/)/,
          vendorDir,
          /ort-wasm-simd-threaded\.mjs$/,
        ],
        use: [babelLoader],
        type: 'javascript/auto',
      },
      {
        test: /\.wasm$/,
        type: 'asset/resource',
        generator: { filename: 'js/[name]-[contenthash][ext]' },
      },
      {
        test: /\.ort$/,
        type: 'asset/resource',
        generator: { filename: 'js/[name]-[contenthash][ext]' },
      },
      {
        test: /ort-wasm-simd-threaded\.mjs$/,
        type: 'asset/resource',
        generator: { filename: 'js/[name]-[contenthash][ext]' },
      },
      {
        test: /\.txt$/,
        type: 'asset/source',
      },
      {
        test: /\.s[ac]ss$/,
        use: [
          { loader: MiniCssExtractPlugin.loader },
          { loader: 'css-loader' },
          { loader: 'resolve-url-loader' },
          {
            loader: 'postcss-loader',
            options: {
              // resolve-url-loader needs an incoming source map even when
              // devtool is off (upstream uses hidden-source-map)
              sourceMap: true,
              postcssOptions: { plugins: ['autoprefixer'] },
            },
          },
          {
            loader: 'thread-loader',
            options: { poolTimeout: 500, poolRespawn: true, workers: 6 },
          },
          { loader: 'sass-loader', options: { sourceMap: true } },
        ],
      },
      {
        test: /\.css$/i,
        oneOf: [
          {
            resourceQuery: /inline/,
            use: [{ loader: 'css-loader' }, { loader: 'postcss-loader' }],
          },
          { use: [MiniCssExtractPlugin.loader, 'css-loader'] },
        ],
      },
      {
        test: /\.(woff2?|ttf|otf)$/,
        type: 'asset/resource',
        generator: { filename: 'fonts/[name]-[contenthash][ext]' },
      },
      {
        test: /\.(svg|gif|png|jpg|pdf|mp4)$/,
        type: 'asset/resource',
        generator: { filename: 'images/[name]-[contenthash][ext]' },
      },
      {
        test: /\.handlebars$/,
        loader: 'handlebars-loader',
        options: {
          compat: true,
          knownHelpersOnly: false,
          runtimePath: 'handlebars/runtime',
        },
      },
      {
        test: /locales\/(\w{2}(-\w{2})?)\.json$/,
        use: [{ loader: path.join(__dirname, 'frontend/translations-loader.js') }],
      },
    ],
  },
  resolve: {
    tsconfig: path.resolve(__dirname, 'tsconfig.json'),
    alias: {
      jquery: require.resolve('jquery'),
      'core-js': getModuleDirectory('core-js'),
      tslib: getModuleDirectory('tslib'),
      react: getModuleDirectory('react'),
      'react-dom': getModuleDirectory('react-dom'),
      zod: getModuleDirectory('zod'),
      '@cloudleaf-modules': cloudleafModulesDir,
      // tsconfig `paths` only apply to files under web/; mirror them so
      // frontend/cloudleaf-modules/* can use the same aliases.
      '@': path.join(__dirname, 'frontend/js'),
      '@shared': path.join(__dirname, 'shared'),
      '@modules': path.join(__dirname, 'modules'),
      '@ol-types': path.join(__dirname, 'types'),
    },
    extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json'],
    conditionNames: ['onnxruntime-web-use-extern-wasm', '...'],
    fallback: {
      events: require.resolve('events'),
      'react/jsx-runtime': 'react/jsx-runtime.js',
      'react/jsx-dev-runtime': 'react/jsx-dev-runtime.js',
    },
  },
  experiments: { asyncWebAssembly: true },
  plugins: [
    new LezerGrammarCompilerPlugin(),
    new WebpackAssetsManifest({
      entrypoints: true,
      publicPath: true,
      output: 'manifest.json',
    }),
    new webpack.EnvironmentPlugin({
      RESET_APP_DATA_TIMER: '120000',
      CYPRESS: false,
    }),
    new webpack.IgnorePlugin({
      resourceRegExp: /^\.\/locale$/,
      contextRegExp: /moment$/,
    }),
    new webpack.ProvidePlugin({ $: 'jquery', jQuery: 'jquery' }),
    // 29.6 MB handwriting model exceeds the Workers 25 MiB per-asset limit.
    new webpack.NormalModuleReplacementPlugin(
      /[\\/]assets[\\/]model\.ort$/,
      modelStub
    ),
    new MiniCssExtractPlugin({
      filename: isProd
        ? 'stylesheets/[name]-[contenthash].css'
        : 'stylesheets/[name].css',
    }),
    new CopyPlugin({
      patterns: [
        {
          from: 'tex-svg.js',
          to: `js/libs/mathjax-${PackageVersions.version.mathjax}`,
          toType: 'dir',
          context: mathjaxDir,
        },
        {
          from: 'input/tex/extensions/**/*.js',
          to: `js/libs/mathjax-${PackageVersions.version.mathjax}`,
          toType: 'dir',
          context: mathjaxDir,
        },
        {
          from: 'ui/**/*',
          to: `js/libs/mathjax-${PackageVersions.version.mathjax}`,
          toType: 'dir',
          context: mathjaxDir,
        },
        {
          from: 'sre/**/*',
          to: `js/libs/mathjax-${PackageVersions.version.mathjax}`,
          toType: 'dir',
          context: mathjaxDir,
        },
        {
          from: '*',
          to: `js/dictionaries/${PackageVersions.version.dictionaries}`,
          toType: 'dir',
          context: `${dictionariesDir}/dictionaries`,
          // tr_TR.dic is 36 MB > 25 MiB Workers static asset limit
          globOptions: { ignore: ['**/tr_TR.*'] },
        },
        { from: 'cmaps', to: 'js/pdfjs-dist/cmaps', context: pdfjsDir },
        { from: 'iccs', to: 'js/pdfjs-dist/iccs', context: pdfjsDir },
        { from: 'wasm', to: 'js/pdfjs-dist/wasm', context: pdfjsDir },
        { from: 'standard_fonts', to: 'fonts/pdfjs-dist', context: pdfjsDir },
        {
          from: 'legacy/web/images',
          to: 'images/pdfjs-dist',
          context: pdfjsDir,
        },
        // socket.io 0.9 client (forked 0.9.17-overleaf-6), loaded by the
        // editor page via <script src="/socket.io/socket.io.js">.
        {
          from: path.join(socketIoClientDir, 'dist/socket.io.js'),
          to: 'socket.io/socket.io.js',
          toType: 'file',
        },
        // Static files from public/ (favicons, img/, web manifest, robots).
        { from: path.join(__dirname, 'public'), to: '.' },
      ],
    }),
  ],
}

// Log which Cloudleaf modules were wired in (helps when debugging the macro).
if (Settings.cloudleafModules && Settings.cloudleafModules.length) {
  // eslint-disable-next-line no-console
  console.log('cloudleaf modules:', Settings.cloudleafModules.join(', '))
}
if (!fs.existsSync(modelStub)) {
  throw new Error('missing config/empty-model.ort stub')
}
