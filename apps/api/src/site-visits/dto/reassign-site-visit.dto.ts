import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class ReassignSiteVisitDto {
  @IsUUID()
  toTeamId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;

  /**
   * Reassign even though a member of the outgoing team still has unsent items
   * on their phone (e.g. the team resigned and the phone will never sync).
   * ADMIN or MANAGER only; the skipped members are written into the audit
   * reason. Whatever is still on those phones does NOT move with the survey.
   */
  @IsOptional()
  @IsBoolean()
  skipUnsyncedCheck?: boolean;
}
