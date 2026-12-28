import { join } from 'node:path'

/** 拍空板前存下的器件 3D 模型（见 board-film.js）；还在，说明上一次没有还原好。单独成一个文件，免得 run 连带加载整个补拍。 */
export const modelsBackup = dir => join(dir, 'wish', 'film', 'models-backup.json')
