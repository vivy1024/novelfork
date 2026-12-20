/** 由 Studio 的 Vite 将发行版工作线程作为同源资源发布，插件自身不依赖 Vite。 */
declare module "maplibre-gl/dist/maplibre-gl-worker.mjs?url" {
  const url: string;
  export default url;
}
