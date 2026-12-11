import { CompleteTaskTool } from './complete-task.js';
import { CreateTaskTool } from './create-task.js';
import { GetTaskTool } from './get-task.js';
import { ListProjectsTool } from './list-projects.js';
import { ListTasksTool } from './list-tasks.js';
import { UpdateTaskTool } from './update-task.js';

export {
  CompleteTaskTool,
  CreateTaskTool,
  GetTaskTool,
  ListProjectsTool,
  ListTasksTool,
  UpdateTaskTool,
};

export const tools = [
  ListProjectsTool,
  ListTasksTool,
  GetTaskTool,
  CreateTaskTool,
  UpdateTaskTool,
  CompleteTaskTool,
] as const;
