import { Module } from '@nestjs/common';
import { DeploymentController } from './deployment.controller';
import { DeploymentService } from './deployment.service';
import { EquipmentController } from './equipment.controller';
import { EquipmentService } from './equipment.service';

@Module({
  controllers: [EquipmentController, DeploymentController],
  providers: [EquipmentService, DeploymentService],
  exports: [EquipmentService, DeploymentService],
})
export class EquipmentModule {}
