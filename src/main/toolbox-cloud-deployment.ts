interface CloudDeployment { origin: string; caPem?: string }
declare const __TOOLBOX_CLOUD_DEPLOYMENT__: CloudDeployment

export const toolboxDeployment: CloudDeployment = typeof __TOOLBOX_CLOUD_DEPLOYMENT__ === 'undefined'
  ? { origin: 'http://127.0.0.1:47281' }
  : __TOOLBOX_CLOUD_DEPLOYMENT__
