import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { isUUID, IsUUID } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { CreateTieEdgeDto } from './dto/create-tie-edge.dto';
import { UpdateTieEdgeStateDto } from './dto/update-tie-edge-state.dto';
import { NetworkService } from './network.service';

class SubstationIdParamDto {
  @IsUUID()
  substationId!: string;
}

class AssetIdParamDto {
  @IsUUID()
  assetId!: string;
}

class FeederIdParamDto {
  @IsUUID()
  feederId!: string;
}

class TieEdgeIdParamDto {
  @IsUUID()
  id!: string;
}

@UseGuards(JwtAuthGuard)
@Controller('network')
export class NetworkController {
  constructor(private readonly networkService: NetworkService) {}

  /** GET /api/v1/network/areas — Mainheads and their Pencawang that hold a
   *  graph: the area picker for viewing many Pencawang on one map. */
  @Get('areas')
  getNetworkAreas(@CurrentUser() user: RequestUser) {
    return this.networkService.getNetworkAreas(user);
  }

  /** GET /api/v1/network/area?mainheadId=…&substationIds=a,b&excludeIds=c —
   *  several Pencawang on one graph: a whole Mainhead (its Pencawang that hold a
   *  graph) plus/minus hand-picked ones, with every tie touching the set. The
   *  Mainhead travels as ONE id so a 200-Pencawang area never overflows the
   *  proxy's request-line limit. */
  @Get('area')
  getAreaNetwork(
    @CurrentUser() user: RequestUser,
    @Query('mainheadId') mainheadId?: string,
    @Query('substationIds') substationIds?: string,
    @Query('excludeIds') excludeIds?: string,
  ) {
    const parseIds = (value: string | undefined, name: string) => {
      const ids = (value ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.some((id) => !isUUID(id))) {
        throw new BadRequestException(`${name} must be a comma-separated list of ids.`);
      }
      return ids;
    };
    if (mainheadId && !isUUID(mainheadId)) {
      throw new BadRequestException('mainheadId must be an id.');
    }
    return this.networkService.getAreaNetwork(user, {
      mainheadId: mainheadId || null,
      substationIds: parseIds(substationIds, 'substationIds'),
      excludeIds: parseIds(excludeIds, 'excludeIds'),
    });
  }

  /** GET /api/v1/network/substations/:substationId — the Pencawang's graph. */
  @Get('substations/:substationId')
  getSubstationNetwork(
    @CurrentUser() user: RequestUser,
    @Param() params: SubstationIdParamDto,
  ) {
    return this.networkService.getSubstationNetwork(user, params.substationId);
  }

  /** GET /api/v1/network/substations/:substationId/route-drawing — the graph
   *  plus per-pole drawing attributes (cables, stays, services, defects) for
   *  the TNB-style Lukisan Laluan. */
  @Get('substations/:substationId/route-drawing')
  getRouteDrawing(
    @CurrentUser() user: RequestUser,
    @Param() params: SubstationIdParamDto,
  ) {
    return this.networkService.getRouteDrawing(user, params.substationId);
  }

  /** GET /api/v1/network/assets/:assetId/downstream — radial isolation set. */
  @Get('assets/:assetId/downstream')
  getDownstream(@CurrentUser() user: RequestUser, @Param() params: AssetIdParamDto) {
    return this.networkService.getDownstream(user, params.assetId);
  }

  /** GET /api/v1/network/feeders/:feederId/isolation — feeder isolation + back-feed. */
  @Get('feeders/:feederId/isolation')
  getFeederIsolation(@CurrentUser() user: RequestUser, @Param() params: FeederIdParamDto) {
    return this.networkService.getFeederIsolation(user, params.feederId);
  }

  /** POST /api/v1/network/tie-edges — capture a NOP (or other) tie-edge. */
  @Post('tie-edges')
  createTieEdge(@CurrentUser() user: RequestUser, @Body() dto: CreateTieEdgeDto) {
    return this.networkService.createTieEdge(user, dto);
  }

  /** PATCH /api/v1/network/tie-edges/:id/state — open / close a tie-edge. */
  @Patch('tie-edges/:id/state')
  setTieEdgeState(
    @CurrentUser() user: RequestUser,
    @Param() params: TieEdgeIdParamDto,
    @Body() dto: UpdateTieEdgeStateDto,
  ) {
    return this.networkService.setTieEdgeState(user, params.id, dto.switchState);
  }
}
